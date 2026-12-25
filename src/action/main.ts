import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { formatMergeQueueConsole, formatTriageConsole } from '../formatters/console.js';
import { formatMergeQueueMarkdown, formatTriageMarkdown } from '../formatters/markdown.js';
import { summarize } from '../formatters/summary.js';
import { plain, truncateLines } from '../formatters/text.js';
import { COMMENT_MAX_LENGTH, upsertComment } from '../github/comments.js';
import type { RepoSlug } from '../github/repository.js';
import { checkAgainstMergeQueue, type CheckMergeQueueOptions } from '../merge-queue.js';
import { MERGE_METHODS, readChoice, readInteger, readList, readRepo } from '../options.js';
import { runTriage, type RunTriageOptions } from '../triage.js';

/** Limit of GitHub for the summary of a step, in bytes. */
const SUMMARY_MAX_BYTES = 1024 * 1024;

/** First line of the comment of each mode, to find it and update it in the next run. */
export const COMMENT_MARKERS = {
  analyze: '<!-- pr-triage-report -->',
  'check-queue': '<!-- pr-triage-queue-check -->',
} as const;

type ActionInputs = {
  writeSummary: boolean;
  /** Pull request or issue to comment on. Undefined when no comment was asked for. */
  commentOn?: number;
} & (
  | { mode: 'analyze'; options: RunTriageOptions & { repository: RepoSlug } }
  | { mode: 'check-queue'; options: CheckMergeQueueOptions & { repository: RepoSlug }; failOnBlocked: boolean }
);

/** What both modes give to the workflow. */
interface ActionResult {
  report: object;
  console: string;
  markdown: string;
  outputs: Record<string, string | number | boolean>;
  /** Why the step has to fail, if it has to. */
  failure?: string;
}

export function readInputs(env: NodeJS.ProcessEnv): ActionInputs {
  // An input that is not set arrives as an empty string
  const input = (name: string): string | undefined =>
    env[`INPUT_${name.replaceAll('-', '_').toUpperCase()}`]?.trim() || undefined;
  const flag = (name: string, fallback: boolean): boolean =>
    (readChoice(name, input(name), ['true', 'false']) ?? String(fallback)) === 'true';

  const mode = readChoice('mode', input('mode'), ['analyze', 'check-queue']) ?? 'analyze';
  const token = input('token') ?? env.GITHUB_TOKEN;
  if (!token) throw new Error('The input "token" is empty');
  const prNumber = readInteger('pr-number', input('pr-number'), 1);
  const bases = readList(input('base-branches') ?? '');

  const commentOn = readInteger('comment-pr-number', input('comment-pr-number'), 1) ?? prNumber;
  const postComment = flag('post-comment', false);
  if (postComment && !commentOn) throw new Error('"post-comment" needs "comment-pr-number"');

  const common = {
    writeSummary: flag('write-summary', true),
    commentOn: postComment ? commentOn : undefined,
  };
  const session = {
    repository: readRepo('repository', input('repository') ?? env.GITHUB_REPOSITORY ?? ''),
    token,
    graphqlUrl: env.GITHUB_GRAPHQL_URL,
    repoDir: path.resolve(input('working-directory') ?? '.'),
    ciMode: true,
    mergeMethod: readChoice('merge-method', input('merge-method'), MERGE_METHODS),
    timeBudgetMs: readInteger('time-budget-ms', input('time-budget-ms'), 1),
  };

  if (mode === 'check-queue') {
    if (!prNumber) throw new Error('The mode "check-queue" needs "pr-number"');
    if (bases.length > 1) throw new Error('The mode "check-queue" accepts only one branch in "base-branches"');
    const options = { ...session, prNumber, baseRef: bases[0] };
    return { mode, ...common, options, failOnBlocked: flag('fail-on-blocked', true) };
  }
  return {
    mode,
    ...common,
    options: {
      ...session,
      baseRefs: bases,
      staleThreshold: readInteger('stale-threshold', input('stale-threshold'), 0),
      maxFilesPerPR: readInteger('max-files-per-pr', input('max-files-per-pr'), 1),
      ignoreHotFiles: readList(input('ignore-hot-files') ?? ''),
    },
  };
}

async function analyze(options: RunTriageOptions): Promise<ActionResult> {
  const report = await runTriage(options);
  const bases = Object.values(report.reportsByBase);
  const summaries = bases.map((base) => summarize(base));
  const total = (values: number[]) => values.reduce((sum, value) => sum + value, 0);
  return {
    report,
    console: formatTriageConsole(report),
    markdown: formatTriageMarkdown(report),
    outputs: {
      partial: report.partial,
      'total-prs': total(summaries.map((s) => s.total)),
      'base-conflicts': total(summaries.map((s) => s.conflicts)),
      'cross-conflicts': total(summaries.map((s) => s.crossConflicts.length)),
      'merge-trains': total(bases.map((base) => base.mergeTrains.length)),
    },
  };
}

async function checkQueue(options: CheckMergeQueueOptions, failOnBlocked: boolean): Promise<ActionResult> {
  const report = await checkAgainstMergeQueue(options);
  const isReady = report.verdict === 'ready';
  return {
    report,
    console: formatMergeQueueConsole(report),
    markdown: formatMergeQueueMarkdown(report),
    outputs: {
      partial: report.partial,
      'total-prs': 1 + report.queueEntries.length,
      'base-conflicts': report.baseEvaluation.status === 'conflict' ? 1 : 0,
      'cross-conflicts': report.queueEntries.filter((entry) => entry.conflictsWithCandidate.length > 0).length,
      verdict: report.verdict,
      'can-enqueue': isReady,
    },
    failure:
      isReady || !failOnBlocked
        ? undefined
        : `PR #${report.candidate.prNumber} is not ready for the merge queue: ${plain(report.reasons.join('; '))}`,
  };
}

export interface RunActionOptions {
  env?: NodeJS.ProcessEnv;
  fetch?: typeof globalThis.fetch;
  /** Writes to the log of the job. */
  log?: (text: string) => void;
}

/** Runs the Action and returns the exit code. */
export async function runAction({
  env = process.env,
  fetch,
  log = (text) => process.stdout.write(`${text}\n`),
}: RunActionOptions = {}): Promise<number> {
  const inputs = readInputs(env);
  const result =
    inputs.mode === 'analyze'
      ? await analyze({ ...inputs.options, fetch })
      : await checkQueue({ ...inputs.options, fetch }, inputs.failOnBlocked);

  // Titles and file names come from the pull requests: without this, one could run workflow commands
  const resume = crypto.randomUUID();
  log(`::stop-commands::${resume}\n${result.console}\n::${resume}::`);

  const reportDir = fs.mkdtempSync(path.join(env.RUNNER_TEMP || os.tmpdir(), 'pr-triage-report-'));
  const reportPath = path.join(reportDir, 'report.json');
  fs.writeFileSync(reportPath, `${JSON.stringify(result.report, null, 2)}\n`);

  // Before the comment, which can fail: the next steps need the outputs anyway
  if (env.GITHUB_OUTPUT) {
    const outputs = Object.entries({ ...result.outputs, 'report-path': reportPath });
    fs.appendFileSync(env.GITHUB_OUTPUT, outputs.map(([name, value]) => `${name}=${value}\n`).join(''));
  }
  if (inputs.writeSummary && env.GITHUB_STEP_SUMMARY) {
    const summary = truncateLines(result.markdown, SUMMARY_MAX_BYTES - 1, Buffer.byteLength);
    fs.appendFileSync(env.GITHUB_STEP_SUMMARY, `${summary}\n`);
  }

  if (inputs.commentOn) {
    const marker = COMMENT_MARKERS[inputs.mode];
    const body = truncateLines(result.markdown, COMMENT_MAX_LENGTH - marker.length - 1);
    const { repository, token } = inputs.options;
    const github = { ...repository, token, fetch };
    try {
      await upsertComment(github, { issue: inputs.commentOn, marker, body, apiUrl: env.GITHUB_API_URL });
    } catch (err) {
      // The usual reason is a pull request from a fork, whose token is read-only
      log(command('warning', `The report could not be posted as a comment. ${(err as Error).message}`));
    }
  }

  if (!result.failure) return 0;
  log(command('error', result.failure));
  return 1;
}

/** A workflow command, with its text escaped as the runner expects. */
export function command(name: 'error' | 'warning', text: string): string {
  return `::${name}::${text.replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A')}`;
}
