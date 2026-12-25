#!/usr/bin/env node
import * as fs from 'node:fs';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { ConsoleFormatter } from '../formatters/console.js';
import { MarkdownFormatter } from '../formatters/markdown.js';
import { formatMergeQueueConsole, formatMergeQueueMarkdown } from '../formatters/merge-queue.js';
import { checkAgainstMergeQueue, type MergeQueueCheckReport } from '../merge-queue.js';
import { runTriage } from '../triage.js';
import type { TriageReport } from '../types.js';

export type OutputFormat = 'console' | 'markdown' | 'json';

export interface AnalyzeCliOptions {
  repo?: string;
  token?: string;
  baseRefs: string[];
  format: OutputFormat;
  output?: string;
  cwd: string;
  staleThreshold?: number;
  maxFilesPerPR?: number;
  timeBudgetMs?: number;
  ignoreHotFiles: string[];
  ciMode: boolean;
}

export interface CheckQueueCliOptions {
  prNumber: number;
  repo?: string;
  token?: string;
  baseRef?: string;
  format: OutputFormat;
  output?: string;
  cwd: string;
  timeBudgetMs?: number;
  ciMode: boolean;
}

export type ParsedCliCommand =
  | { kind: 'help' }
  | { kind: 'version' }
  | { kind: 'analyze'; options: AnalyzeCliOptions }
  | { kind: 'check-queue'; options: CheckQueueCliOptions };

export interface RepoSlug {
  owner: string;
  repo: string;
}

function readPackageVersion(): string {
  try {
    const pkgUrl = new URL('../../package.json', import.meta.url);
    const pkg = JSON.parse(fs.readFileSync(pkgUrl, 'utf8')) as { version?: unknown };
    return typeof pkg.version === 'string' && pkg.version.length > 0 ? pkg.version : '0.0.0';
  } catch {
    return '0.0.0';
  }
}

export function formatHelp(): string {
  return [
    'Usage: pr-triage <command> [options]',
    '',
    'Commands:',
    '  analyze                    Analyze open pull requests for conflicts and merge trains',
    '  check-queue                Pre-check a PR against active GitHub Merge Queue entries',
    '',
    'Options:',
    '  --pr <number>              Pull request number to check (required for check-queue)',
    '  --repo <owner/name>        Repository slug (auto-detected from origin remote if omitted)',
    '  --token <token>            GitHub token (fallback: GITHUB_TOKEN, GH_TOKEN, or `gh auth token`)',
    '  --base <branch>            Target base branch (repeatable or comma-separated for analyze)',
    '  --format <fmt>             Output format: console | markdown | json (default: console)',
    '  --output <file>            Write output to file instead of stdout',
    '  --cwd <dir>                Target repository directory (default: current directory)',
    '  --stale-threshold <n>      Commits behind base/CI before marking PR stale (analyze)',
    '  --max-files <n>            Max changed files per PR before skipping pairwise checks (analyze)',
    '  --time-budget <ms>         Overall time budget in milliseconds',
    '  --ignore-hot-files <glob>  Hot file glob to ignore during pruning (analyze)',
    '  --ci                       CI mode (unshallows shallow clones with --filter=blob:none)',
    '  -h, --help                 Show this help message',
    '  -v, --version              Show version number',
  ].join('\n');
}

function splitCommaValues(values?: string[]): string[] {
  if (!values || values.length === 0) return [];
  const result: string[] = [];
  const seen = new Set<string>();
  for (const raw of values) {
    for (const part of raw.split(',')) {
      const trimmed = part.trim();
      if (trimmed.length === 0 || seen.has(trimmed)) continue;
      seen.add(trimmed);
      result.push(trimmed);
    }
  }
  return result;
}

function parseIntegerFlag(name: string, raw: string | undefined, min: number): number | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`Invalid value for ${name}: "${raw}" (expected an integer >= ${min})`);
  }
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value) || value < min) {
    throw new Error(`Invalid value for ${name}: "${raw}" (expected an integer >= ${min})`);
  }
  return value;
}

/**
 * Parses an explicit `owner/repo` slug.
 */
export function parseOwnerRepo(value: string): RepoSlug {
  const trimmed = value.trim();
  const parts = trimmed.split('/');
  if (
    parts.length !== 2 ||
    !parts[0] ||
    !parts[1] ||
    parts[0] === '.' ||
    parts[0] === '..' ||
    parts[1] === '.' ||
    parts[1] === '..' ||
    !/^[A-Za-z0-9._-]+$/.test(parts[0]) ||
    !/^[A-Za-z0-9._-]+$/.test(parts[1])
  ) {
    throw new Error(`Invalid --repo value "${value}": expected "owner/name"`);
  }
  return { owner: parts[0], repo: parts[1] };
}

/**
 * Parses a Git remote URL (HTTPS, SSH, or SCP-style) into `{ owner, repo }`.
 * Returns `null` when the URL does not match a standard remote format.
 */
export function parseRemoteRepo(remoteUrl: string): RepoSlug | null {
  const trimmed = remoteUrl.trim();
  if (!trimmed) return null;

  let pathPart: string | null = null;

  // HTTPS / HTTP / SSH URL: https://github.com/owner/repo(.git), ssh://git@github.com(:22)/owner/repo(.git)
  const urlMatch = trimmed.match(/^(?:https?|ssh):\/\/(?:[^/@]+@)?[^/:]+(?::\d+)?\/(.+?)\/?$/i);
  if (urlMatch) {
    pathPart = urlMatch[1];
  } else {
    // SCP-like SSH syntax: git@github.com:owner/repo(.git)
    const scpMatch = trimmed.match(/^(?:[^/@\s]+@)?[^/:\s]+:([^/\s][^:\s]*?)\/?$/);
    if (scpMatch) {
      // Avoid matching Windows absolute paths like C:\repo or C:/repo
      const candidate = scpMatch[1];
      if (!/^[A-Za-z]:[\\/]/.test(trimmed)) {
        pathPart = candidate;
      }
    }
  }

  if (!pathPart) return null;
  const cleaned = pathPart.replace(/\.git$/i, '');
  const segments = cleaned.split('/');
  if (segments.length !== 2) return null;

  const [owner, repo] = segments;
  if (
    !owner ||
    !repo ||
    owner === '.' ||
    owner === '..' ||
    repo === '.' ||
    repo === '..' ||
    !/^[A-Za-z0-9._-]+$/.test(owner) ||
    !/^[A-Za-z0-9._-]+$/.test(repo)
  ) {
    return null;
  }

  return { owner, repo };
}

export function redactUrlCredentials(url: string): string {
  return url
    .replace(/(\/\/)[^/@\s]+@/, '$1***@')
    .replace(/^([^/@:\s]+):[^/@\s]+@/, '$1:***@');
}

function detectRepoFromGit(cwd: string): RepoSlug {
  let remoteUrl: string;
  try {
    remoteUrl = execFileSync('git', ['remote', 'get-url', 'origin'], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(
      `Could not detect repository from "git remote get-url origin" in "${cwd}". Pass --repo owner/name explicitly. (${message})`
    );
  }

  const parsed = parseRemoteRepo(remoteUrl);
  if (!parsed) {
    throw new Error(
      `Could not parse owner/repo from origin URL "${redactUrlCredentials(remoteUrl)}". Pass --repo owner/name explicitly.`
    );
  }
  return parsed;
}

export function resolveToken(
  explicitToken?: string,
  env: NodeJS.ProcessEnv = process.env,
  execGhToken: () => string | null = defaultExecGhToken
): string {
  const direct = explicitToken?.trim();
  if (direct) return direct;

  const envToken = env.GITHUB_TOKEN?.trim() || env.GH_TOKEN?.trim();
  if (envToken) return envToken;

  const ghToken = execGhToken()?.trim();
  if (ghToken) return ghToken;

  throw new Error(
    'GitHub token not found. Provide --token <tok>, set GITHUB_TOKEN or GH_TOKEN, or authenticate with `gh auth login`.'
  );
}

function defaultExecGhToken(): string | null {
  try {
    const out = execFileSync('gh', ['auth', 'token'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 5000,
    }).trim();
    return out || null;
  } catch {
    return null;
  }
}

export function parseCliArgs(argv: string[]): ParsedCliCommand {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    strict: true,
    options: {
      pr: { type: 'string' },
      repo: { type: 'string' },
      token: { type: 'string' },
      base: { type: 'string', multiple: true },
      format: { type: 'string' },
      output: { type: 'string' },
      cwd: { type: 'string' },
      'stale-threshold': { type: 'string' },
      'max-files': { type: 'string' },
      'time-budget': { type: 'string' },
      'ignore-hot-files': { type: 'string', multiple: true },
      ci: { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
      version: { type: 'boolean', short: 'v', default: false },
    },
  });

  if (values.help) {
    return { kind: 'help' };
  }

  if (values.version) {
    return { kind: 'version' };
  }

  if (positionals.length === 0) {
    throw new Error(
      'Missing command. Expected "pr-triage analyze" or "pr-triage check-queue". Run with --help for usage.'
    );
  }

  const [command, ...rest] = positionals;
  if (command !== 'analyze' && command !== 'check-queue') {
    throw new Error(
      `Unknown command "${command}". Expected "analyze" or "check-queue". Run with --help for usage.`
    );
  }
  if (rest.length > 0) {
    throw new Error(`Unexpected positional argument(s): ${rest.join(', ')}`);
  }

  const rawFormat = (values.format ?? 'console').trim().toLowerCase();
  if (rawFormat !== 'console' && rawFormat !== 'markdown' && rawFormat !== 'json') {
    throw new Error(
      `Invalid value for --format: "${values.format}" (expected "console", "markdown", or "json")`
    );
  }

  if (values.repo !== undefined) {
    parseOwnerRepo(values.repo);
  }

  if (command === 'check-queue') {
    const prNumber = parseIntegerFlag('--pr', values.pr, 1);
    if (prNumber === undefined) {
      throw new Error('Missing required flag --pr <number> for "check-queue".');
    }
    const baseRefs = splitCommaValues(values.base);
    if (baseRefs.length > 1) {
      throw new Error('Only a single --base <branch> may be specified for "check-queue".');
    }

    return {
      kind: 'check-queue',
      options: {
        prNumber,
        repo: values.repo?.trim(),
        token: values.token,
        baseRef: baseRefs[0],
        format: rawFormat,
        output: values.output,
        cwd: path.resolve(values.cwd ?? process.cwd()),
        timeBudgetMs: parseIntegerFlag('--time-budget', values['time-budget'], 1),
        ciMode: Boolean(values.ci),
      },
    };
  }

  if (values.pr !== undefined) {
    throw new Error('Flag --pr is only supported with the "check-queue" command.');
  }

  return {
    kind: 'analyze',
    options: {
      repo: values.repo?.trim(),
      token: values.token,
      baseRefs: splitCommaValues(values.base),
      format: rawFormat,
      output: values.output,
      cwd: path.resolve(values.cwd ?? process.cwd()),
      staleThreshold: parseIntegerFlag('--stale-threshold', values['stale-threshold'], 0),
      maxFilesPerPR: parseIntegerFlag('--max-files', values['max-files'], 1),
      timeBudgetMs: parseIntegerFlag('--time-budget', values['time-budget'], 1),
      ignoreHotFiles: splitCommaValues(values['ignore-hot-files']),
      ciMode: Boolean(values.ci),
    },
  };
}

export function formatReport(report: TriageReport, format: OutputFormat): string {
  switch (format) {
    case 'json':
      return JSON.stringify(report, null, 2);
    case 'markdown':
      return MarkdownFormatter.formatReport(report);
    case 'console':
      return ConsoleFormatter.format(report);
  }
}

export function formatMergeQueueReport(
  report: MergeQueueCheckReport,
  format: OutputFormat
): string {
  switch (format) {
    case 'json':
      return JSON.stringify(report, null, 2);
    case 'markdown':
      return formatMergeQueueMarkdown(report);
    case 'console':
      return formatMergeQueueConsole(report);
  }
}

export async function main(argv: string[] = process.argv.slice(2)): Promise<void> {
  const parsed = parseCliArgs(argv);

  if (parsed.kind === 'help') {
    process.stdout.write(`${formatHelp()}\n`);
    return;
  }

  if (parsed.kind === 'version') {
    process.stdout.write(`${readPackageVersion()}\n`);
    return;
  }

  if (parsed.kind === 'check-queue') {
    const { options } = parsed;
    const { owner, repo } = options.repo
      ? parseOwnerRepo(options.repo)
      : detectRepoFromGit(options.cwd);
    const token = resolveToken(options.token);

    const report = await checkAgainstMergeQueue({
      owner,
      repo,
      token,
      prNumber: options.prNumber,
      baseRef: options.baseRef,
      repoDir: options.cwd,
      timeBudgetMs: options.timeBudgetMs,
      ciMode: options.ciMode,
    });

    const rendered = formatMergeQueueReport(report, options.format);
    if (options.output) {
      const outPath = path.resolve(options.output);
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      fs.writeFileSync(outPath, `${rendered}\n`, 'utf8');
    } else {
      process.stdout.write(`${rendered}\n`);
    }

    if (!report.canEnqueue) {
      process.exitCode = 1;
    }
    return;
  }

  const { options } = parsed;
  const { owner, repo } = options.repo
    ? parseOwnerRepo(options.repo)
    : detectRepoFromGit(options.cwd);
  const token = resolveToken(options.token);

  const report = await runTriage({
    owner,
    repo,
    token,
    repoDir: options.cwd,
    baseRefs: options.baseRefs.length > 0 ? options.baseRefs : undefined,
    staleThreshold: options.staleThreshold,
    maxFilesPerPR: options.maxFilesPerPR,
    timeBudgetMs: options.timeBudgetMs,
    ignoreHotFiles: options.ignoreHotFiles.length > 0 ? options.ignoreHotFiles : undefined,
    ciMode: options.ciMode,
  });

  const rendered = formatReport(report, options.format);
  if (options.output) {
    const outPath = path.resolve(options.output);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, `${rendered}\n`, 'utf8');
  } else {
    process.stdout.write(`${rendered}\n`);
  }
}

function isDirectExecution(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return pathToFileURL(fs.realpathSync(entry)).href === import.meta.url;
  } catch {
    return pathToFileURL(path.resolve(entry)).href === import.meta.url;
  }
}

if (isDirectExecution()) {
  main().catch((err: unknown) => {
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(`Error: ${message}\n`);
    process.exitCode = 1;
  });
}
