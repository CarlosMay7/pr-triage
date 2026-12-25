import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { parseArgs } from 'node:util';
import { formatMergeQueueConsole, formatTriageConsole } from '../formatters/console.js';
import { formatMergeQueueMarkdown, formatTriageMarkdown } from '../formatters/markdown.js';
import { parseRemoteUrl, type RepoSlug } from '../github/repository.js';
import { checkAgainstMergeQueue, type CheckMergeQueueOptions, type QueueVerdict } from '../merge-queue.js';
import { MERGE_METHODS, readChoice, readInteger, readList, readRepo } from '../options.js';
import { runTriage, type RunTriageOptions } from '../triage.js';
import { readToolVersion } from '../version.js';

const FORMATS = ['console', 'markdown', 'json'] as const;
export type OutputFormat = (typeof FORMATS)[number];

interface CommonArgs {
  /** Read from the remote when it is missing. */
  slug?: RepoSlug;
  token?: string;
  format: OutputFormat;
  output?: string;
}

/** What `main` adds by itself. */
type Resolved = 'owner' | 'repo' | 'token' | 'graphqlUrl' | 'fetch';

export type CliCommand =
  | { kind: 'help' }
  | { kind: 'version' }
  | (CommonArgs & { kind: 'analyze'; options: Omit<RunTriageOptions, Resolved> })
  | (CommonArgs & { kind: 'check-queue'; options: Omit<CheckMergeQueueOptions, Resolved> });

export const EXIT_CODES: Record<QueueVerdict | 'error', number> = { ready: 0, blocked: 1, unknown: 2, error: 2 };

export const HELP = `Usage: pr-triage <command> [options]

Run it inside a clone of the repository. The clone is not modified.

Commands:
  analyze                    Find conflicts between the open pull requests, and the order to merge them
  check-queue                Check whether a pull request would still merge after the merge queue

Options:
  --repo <owner/name>        Repository (default: the one the remote points to)
  --remote <name>            Git remote of the repository (default: origin)
  --token <token>            GitHub token (default: GITHUB_TOKEN, GH_TOKEN or \`gh auth token\`)
  --base <branch>            Base branch (default: all of them; check-queue: the one of the pull request).
                             analyze accepts several, repeated or separated by commas
  --merge-method <method>    How the pull requests will be merged: merge | squash | rebase
                             (default: merge; check-queue: the one of the queue)
  --time-budget <ms>         Time limit for the merges, without the downloads (default: 60000)
  --format <format>          console | markdown | json (default: console)
  --output <file>            Write the report to a file
  --cwd <dir>                Directory of the clone (default: the current one)
  --ci                       Complete the history of a shallow clone. This does modify the clone
  -h, --help                 Show this help
  -v, --version              Show the version

Only for analyze:
  --stale-threshold <n>      Commits behind the base to mark a pull request as stale (default: 10)
  --max-files <n>            Do not compare pull requests that change more files (default: 500)
  --ignore-hot-files <glob>  List apart the conflicts that are only in these files. Can be repeated

Only for check-queue:
  --pr <number>              Pull request to check (required)

Exit codes:
  0  Finished. check-queue: the pull request can enter the queue
  1  check-queue: the pull request is blocked
  2  Error. check-queue: something could not be evaluated, so there is no verdict

GitHub Enterprise Server: set GITHUB_GRAPHQL_URL to https://<host>/api/graphql.`;

/** Options that make no sense for the other command. */
const ONLY_FOR = {
  pr: 'check-queue',
  'stale-threshold': 'analyze',
  'max-files': 'analyze',
  'ignore-hot-files': 'analyze',
} as const;

export function parseCliArgs(argv: string[]): CliCommand {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      pr: { type: 'string' },
      repo: { type: 'string' },
      remote: { type: 'string' },
      token: { type: 'string' },
      base: { type: 'string', multiple: true, default: [] },
      'merge-method': { type: 'string' },
      'time-budget': { type: 'string' },
      format: { type: 'string' },
      output: { type: 'string' },
      cwd: { type: 'string' },
      ci: { type: 'boolean' },
      'stale-threshold': { type: 'string' },
      'max-files': { type: 'string' },
      'ignore-hot-files': { type: 'string', multiple: true },
      help: { type: 'boolean', short: 'h' },
      version: { type: 'boolean', short: 'v' },
    },
  });
  if (values.help) return { kind: 'help' };
  if (values.version) return { kind: 'version' };

  const [kind, ...rest] = positionals;
  if (kind !== 'analyze' && kind !== 'check-queue') {
    throw new Error(`${kind ? `Unknown command "${kind}"` : 'Missing command'}: use analyze or check-queue`);
  }
  if (rest.length > 0) throw new Error(`Unexpected argument: ${rest.join(' ')}`);
  for (const [flag, command] of Object.entries(ONLY_FOR)) {
    if (values[flag as keyof typeof ONLY_FOR] !== undefined && command !== kind) {
      throw new Error(`--${flag} is only for ${command}`);
    }
  }

  const common: CommonArgs = {
    slug: values.repo === undefined ? undefined : readRepo('--repo', values.repo),
    token: values.token,
    format: readChoice('--format', values.format, FORMATS) ?? 'console',
    output: values.output,
  };
  const session = {
    repoDir: path.resolve(values.cwd ?? '.'),
    remote: values.remote,
    ciMode: values.ci,
    mergeMethod: readChoice('--merge-method', values['merge-method'], MERGE_METHODS),
    timeBudgetMs: readInteger('--time-budget', values['time-budget'], 1),
  };
  const bases = readList(...values.base);

  if (kind === 'check-queue') {
    const prNumber = readInteger('--pr', values.pr, 1);
    if (prNumber === undefined) throw new Error('check-queue needs --pr <number>');
    if (bases.length > 1) throw new Error('check-queue accepts only one --base');
    return { kind, ...common, options: { ...session, prNumber, baseRef: bases[0] } };
  }
  return {
    kind,
    ...common,
    options: {
      ...session,
      baseRefs: bases,
      staleThreshold: readInteger('--stale-threshold', values['stale-threshold'], 0),
      maxFilesPerPR: readInteger('--max-files', values['max-files'], 1),
      ignoreHotFiles: readList(...(values['ignore-hot-files'] ?? [])),
    },
  };
}

/** The repository that a remote points to. */
function detectRepo(cwd: string, remote = 'origin'): RepoSlug {
  let url: string;
  try {
    url = execFileSync('git', ['remote', 'get-url', '--', remote], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  } catch (err) {
    const detail = String((err as { stderr?: string }).stderr || (err as Error).message).trim();
    throw new Error(`Could not read the remote "${remote}" in ${cwd}: ${detail}. Use --cwd, --remote or --repo.`);
  }
  const slug = parseRemoteUrl(url);
  if (!slug) {
    const withoutPassword = url.replace(/\/\/[^/@]+@/, '//***@');
    throw new Error(`Could not tell the repository from the URL "${withoutPassword}". Use --repo.`);
  }
  return slug;
}

export function resolveToken(
  explicit: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
  readGhToken: () => string | undefined = ghToken
): string {
  const token = explicit?.trim() || env.GITHUB_TOKEN?.trim() || env.GH_TOKEN?.trim() || readGhToken()?.trim();
  if (!token) {
    throw new Error('No GitHub token: set GITHUB_TOKEN or GH_TOKEN, use --token, or sign in with `gh auth login`');
  }
  return token;
}

function ghToken(): string | undefined {
  try {
    return execFileSync('gh', ['auth', 'token'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 });
  } catch {
    return undefined; // gh is not installed or has no session
  }
}

/** Runs the command and returns the exit code. */
export async function main(argv: string[]): Promise<number> {
  const command = parseCliArgs(argv);
  if (command.kind === 'help') return print(HELP);
  if (command.kind === 'version') return print(readToolVersion());

  const { owner, repo } = command.slug ?? detectRepo(command.options.repoDir!, command.options.remote);
  const github = {
    owner,
    repo,
    token: resolveToken(command.token),
    graphqlUrl: process.env.GITHUB_GRAPHQL_URL?.trim() || undefined,
  };

  if (command.kind === 'analyze') {
    const report = await runTriage({ ...command.options, ...github });
    const render = { console: formatTriageConsole, markdown: formatTriageMarkdown, json: toJson };
    return print(render[command.format](report), command.output);
  }
  const report = await checkAgainstMergeQueue({ ...command.options, ...github });
  const render = { console: formatMergeQueueConsole, markdown: formatMergeQueueMarkdown, json: toJson };
  print(render[command.format](report), command.output);
  return EXIT_CODES[report.verdict];
}

function toJson(report: object): string {
  return JSON.stringify(report, null, 2);
}

function print(text: string, file?: string): number {
  if (file === undefined) {
    process.stdout.write(`${text}\n`);
  } else {
    fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
    fs.writeFileSync(file, `${text}\n`);
    process.stderr.write(`Report written to ${file}\n`);
  }
  return 0;
}
