import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  GITHUB_COMMENT_MAX_LENGTH,
  GITHUB_STEP_SUMMARY_MAX_BYTES,
  MarkdownFormatter,
} from '../formatters/markdown.js';
import { formatMergeQueueMarkdown } from '../formatters/merge-queue.js';
import {
  checkAgainstMergeQueue,
  type CheckMergeQueueOptions,
  type MergeQueueCheckReport,
} from '../merge-queue.js';
import { runTriage, type RunTriageOptions } from '../triage.js';
import type { TriageReport } from '../types.js';

export const STICKY_COMMENT_MARKER = '<!-- pr-triage-report -->';
export const DEFAULT_GITHUB_API_URL = 'https://api.github.com';

export type ActionMode = 'analyze' | 'check-queue';

export interface ActionInputs {
  mode: ActionMode;
  prNumber?: number;
  failOnBlocked: boolean;
  token: string;
  owner: string;
  repo: string;
  baseRefs: string[];
  staleThreshold: number;
  maxFilesPerPR: number;
  timeBudgetMs: number;
  ignoreHotFiles: string[];
  writeSummary: boolean;
  postComment: boolean;
  commentPrNumber?: number;
  workingDirectory: string;
}

export interface ReportMetrics {
  partial: boolean;
  totalPrs: number;
  baseConflicts: number;
  crossConflicts: number;
  mergeTrains: number;
}

export interface UpsertStickyCommentOptions {
  owner: string;
  repo: string;
  prNumber: number;
  token: string;
  body: string;
  apiBaseUrl?: string;
  fetch?: typeof globalThis.fetch;
  maxPages?: number;
}

export interface RunActionOptions {
  env?: NodeJS.ProcessEnv;
  fetch?: typeof globalThis.fetch;
  apiBaseUrl?: string;
  outputDir?: string;
  triageRunner?: (options: RunTriageOptions) => Promise<TriageReport>;
  mergeQueueRunner?: (options: CheckMergeQueueOptions) => Promise<MergeQueueCheckReport>;
}

export interface ActionResult {
  mode?: ActionMode;
  report?: TriageReport;
  mergeQueueReport?: MergeQueueCheckReport;
  canEnqueue?: boolean;
  shouldFail?: boolean;
  reportPath: string;
  metrics: ReportMetrics;
  summaryWritten: boolean;
  commentAction?: 'created' | 'updated';
}

export function redactSecret(text: string, secret?: string): string {
  if (!secret) return text;
  const trimmed = secret.trim();
  if (!trimmed) return text;
  return text.split(trimmed).join('***');
}

function parseListInput(raw: string | undefined): string[] {
  if (!raw) return [];
  const result: string[] = [];
  const seen = new Set<string>();
  for (const part of raw.split(/[,\r\n]+/)) {
    const trimmed = part.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    result.push(trimmed);
  }
  return result;
}

function parseBooleanInput(name: string, raw: string | undefined, defaultValue: boolean): boolean {
  if (raw === undefined || raw.trim() === '') return defaultValue;
  const normalized = raw.trim().toLowerCase();
  if (normalized === 'true' || normalized === '1' || normalized === 'yes') return true;
  if (normalized === 'false' || normalized === '0' || normalized === 'no') return false;
  throw new Error(`Invalid boolean value for input "${name}": "${raw}"`);
}

function parseIntegerInput(
  name: string,
  raw: string | undefined,
  defaultValue: number,
  min: number
): number {
  if (raw === undefined || raw.trim() === '') return defaultValue;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`Invalid integer value for input "${name}": "${raw}" (expected >= ${min})`);
  }
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value) || value < min) {
    throw new Error(`Invalid integer value for input "${name}": "${raw}" (expected >= ${min})`);
  }
  return value;
}

function parseRepositorySlug(raw: string | undefined): { owner: string; repo: string } {
  const value = raw?.trim() ?? '';
  const parts = value.split('/');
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
    throw new Error(`Invalid repository input "${value}": expected "owner/repo"`);
  }
  return { owner: parts[0], repo: parts[1] };
}

export function parseActionInputs(env: NodeJS.ProcessEnv = process.env): ActionInputs {
  const rawMode = (env.INPUT_MODE?.trim() || 'analyze').toLowerCase();
  if (rawMode !== 'analyze' && rawMode !== 'check-queue') {
    throw new Error(`Invalid input "mode": "${env.INPUT_MODE}" (expected "analyze" or "check-queue")`);
  }
  const mode: ActionMode = rawMode;

  const token = (env.INPUT_TOKEN || env.GITHUB_TOKEN || env.GH_TOKEN || '').trim();
  if (!token) {
    throw new Error('Missing GitHub token. Provide the "token" input or set GITHUB_TOKEN.');
  }

  const { owner, repo } = parseRepositorySlug(env.INPUT_REPOSITORY || env.GITHUB_REPOSITORY);
  const baseRefs = parseListInput(env.INPUT_BASE_BRANCHES);
  const postComment = parseBooleanInput('post-comment', env.INPUT_POST_COMMENT, false);
  const failOnBlocked = parseBooleanInput('fail-on-blocked', env.INPUT_FAIL_ON_BLOCKED, true);

  let prNumber: number | undefined;
  const rawCandidatePr = env.INPUT_PR_NUMBER?.trim();
  if (rawCandidatePr) {
    prNumber = parseIntegerInput('pr-number', rawCandidatePr, 0, 1);
  }
  if (mode === 'check-queue') {
    if (prNumber === undefined) {
      throw new Error('Input "pr-number" is required when "mode" is set to "check-queue".');
    }
    if (baseRefs.length > 1) {
      throw new Error(
        'Only a single branch may be specified in "base-branches" when "mode" is "check-queue".'
      );
    }
  }

  let commentPrNumber: number | undefined;
  const rawPrNumber = env.INPUT_COMMENT_PR_NUMBER?.trim();
  if (rawPrNumber) {
    commentPrNumber = parseIntegerInput('comment-pr-number', rawPrNumber, 0, 1);
  } else if (mode === 'check-queue' && postComment && prNumber !== undefined) {
    commentPrNumber = prNumber;
  }
  if (postComment && commentPrNumber === undefined) {
    throw new Error(
      'Input "comment-pr-number" is required when "post-comment" is set to true.'
    );
  }

  const rawWorkingDir = env.INPUT_WORKING_DIRECTORY?.trim() || '.';

  return {
    mode,
    prNumber,
    failOnBlocked,
    token,
    owner,
    repo,
    baseRefs,
    staleThreshold: parseIntegerInput('stale-threshold', env.INPUT_STALE_THRESHOLD, 10, 0),
    maxFilesPerPR: parseIntegerInput('max-files-per-pr', env.INPUT_MAX_FILES_PER_PR, 500, 1),
    timeBudgetMs: parseIntegerInput('time-budget-ms', env.INPUT_TIME_BUDGET_MS, 60_000, 1),
    ignoreHotFiles: parseListInput(env.INPUT_IGNORE_HOT_FILES),
    writeSummary: parseBooleanInput('write-summary', env.INPUT_WRITE_SUMMARY, true),
    postComment,
    commentPrNumber,
    workingDirectory: path.resolve(rawWorkingDir),
  };
}

export function computeReportMetrics(report: TriageReport): ReportMetrics {
  let totalPrs = 0;
  let baseConflicts = 0;
  let crossConflicts = 0;
  let mergeTrains = 0;

  for (const baseReport of Object.values(report.reportsByBase)) {
    totalPrs += baseReport.diagnostics.length;
    baseConflicts += baseReport.diagnostics.filter(
      (d) => d.baseEvaluation.status === 'conflict'
    ).length;
    crossConflicts += baseReport.pairMatrix.filter(
      (p) => p.status.state === 'evaluated' && p.status.evaluation.status === 'conflict'
    ).length;
    mergeTrains += baseReport.mergeTrains.length;
  }

  return {
    partial: report.partial,
    totalPrs,
    baseConflicts,
    crossConflicts,
    mergeTrains,
  };
}

function closeOpenDetails(markdown: string): string {
  const openCount = (markdown.match(/<details>/g) ?? []).length;
  const closeCount = (markdown.match(/<\/details>/g) ?? []).length;
  const unclosed = Math.max(0, openCount - closeCount);
  return unclosed > 0 ? '\n' + '</details>\n'.repeat(unclosed) : '';
}

function sliceToUtf8Bytes(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return '';
  const buf = Buffer.from(text, 'utf8');
  if (buf.byteLength <= maxBytes) return text;
  let end = maxBytes;
  while (end > 0 && (buf[end] & 0xc0) === 0x80) {
    end--;
  }
  return buf.subarray(0, end).toString('utf8');
}

/**
 * Truncates Markdown content safely on Unicode code point boundaries so its
 * UTF-8 byte length never exceeds `maxBytes`, closing any unclosed `<details>` tags.
 */
export function truncateToUtf8Bytes(content: string, maxBytes: number): string {
  if (maxBytes <= 0) return '';
  if (Buffer.byteLength(content, 'utf8') <= maxBytes) return content;

  const notice = `\n\n> ⚠️ Output truncated to fit platform size limit (${maxBytes} bytes).`;
  const noticeBytes = Buffer.byteLength(notice, 'utf8');
  if (noticeBytes >= maxBytes) {
    return sliceToUtf8Bytes(notice, maxBytes);
  }

  let budget = maxBytes - noticeBytes;
  let kept = sliceToUtf8Bytes(content, budget);
  const lastNewline = kept.lastIndexOf('\n');
  if (lastNewline > 0) {
    kept = kept.slice(0, lastNewline);
  }

  let closing = closeOpenDetails(kept);
  let suffix = closing + notice;
  while (kept.length > 0 && Buffer.byteLength(kept + suffix, 'utf8') > maxBytes) {
    budget = Math.max(0, maxBytes - Buffer.byteLength(suffix, 'utf8'));
    kept = sliceToUtf8Bytes(kept, budget);
    closing = closeOpenDetails(kept);
    suffix = closing + notice;
  }

  const result = kept + suffix;
  return Buffer.byteLength(result, 'utf8') <= maxBytes ? result : sliceToUtf8Bytes(result, maxBytes);
}

export function formatStickyMarkdown(
  body: string,
  maxLength: number = GITHUB_COMMENT_MAX_LENGTH
): string {
  const prefix = `${STICKY_COMMENT_MARKER}\n`;
  const combined = `${prefix}${body}`;

  if (combined.length <= maxLength) {
    return combined;
  }

  const notice = `\n\n> ⚠️ Output truncated to fit platform size limit (${maxLength} chars).`;
  let kept = body.slice(0, Math.max(0, maxLength - prefix.length - notice.length));
  const closing = closeOpenDetails(kept);
  if (prefix.length + kept.length + closing.length + notice.length > maxLength) {
    kept = kept.slice(
      0,
      Math.max(0, maxLength - prefix.length - closing.length - notice.length)
    );
  }
  return `${prefix}${kept}${closing}${notice}`.slice(0, maxLength);
}

/**
 * Formats a Markdown report as a sticky PR comment containing `STICKY_COMMENT_MARKER`
 * and strictly capped at `maxLength` characters (defaults to 65,536).
 */
export function formatStickyComment(
  report: TriageReport,
  maxLength: number = GITHUB_COMMENT_MAX_LENGTH
): string {
  const prefix = `${STICKY_COMMENT_MARKER}\n`;
  const bodyBudget = Math.max(0, maxLength - prefix.length);
  const body = MarkdownFormatter.formatReport(report, { maxLength: bodyBudget });
  return formatStickyMarkdown(body, maxLength);
}

interface GitHubIssueComment {
  id: number;
  body?: string | null;
}

function hasNextLink(linkHeader: string | null): boolean {
  if (!linkHeader) return false;
  return /rel="next"/i.test(linkHeader);
}

/**
 * Creates or updates a sticky PR comment identified by `STICKY_COMMENT_MARKER`
 * via the GitHub REST API using global/injectable `fetch`.
 */
export async function upsertStickyComment(
  options: UpsertStickyCommentOptions
): Promise<'created' | 'updated'> {
  if (!Number.isSafeInteger(options.prNumber) || options.prNumber <= 0) {
    throw new Error(`Invalid PR number for sticky comment: ${String(options.prNumber)}`);
  }

  const fetchImpl = options.fetch ?? globalThis.fetch;
  if (typeof fetchImpl !== 'function') {
    throw new Error('No fetch implementation available');
  }

  const apiBaseUrl = (options.apiBaseUrl ?? DEFAULT_GITHUB_API_URL).replace(/\/+$/, '');
  const maxPages = options.maxPages ?? 20;
  const headers = {
    Accept: 'application/vnd.github+json',
    Authorization: `Bearer ${options.token}`,
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'pr-triage',
    'Content-Type': 'application/json',
  };

  let existingCommentId: number | undefined;
  for (let page = 1; page <= maxPages; page++) {
    const listUrl = `${apiBaseUrl}/repos/${encodeURIComponent(options.owner)}/${encodeURIComponent(options.repo)}/issues/${options.prNumber}/comments?per_page=100&page=${page}`;
    const listRes = await fetchImpl(listUrl, { method: 'GET', headers });
    if (!listRes.ok) {
      const detail = redactSecret(
        (await listRes.text().catch(() => '')).slice(0, 500),
        options.token
      );
      throw new Error(
        `Failed to list PR #${options.prNumber} comments (${listRes.status} ${listRes.statusText})${detail ? `: ${detail}` : ''}`
      );
    }

    const comments = (await listRes.json()) as GitHubIssueComment[];
    const match = comments.find(
      (c) => typeof c.body === 'string' && c.body.includes(STICKY_COMMENT_MARKER)
    );
    if (match) {
      if (!Number.isSafeInteger(match.id) || match.id <= 0) {
        throw new Error(`Invalid existing comment id received from GitHub API: ${String(match.id)}`);
      }
      existingCommentId = match.id;
      break;
    }

    if (comments.length < 100 && !hasNextLink(listRes.headers.get('link'))) {
      break;
    }
  }

  const bodyText =
    options.body.length <= GITHUB_COMMENT_MAX_LENGTH
      ? options.body
      : options.body.slice(0, GITHUB_COMMENT_MAX_LENGTH);

  if (existingCommentId !== undefined) {
    const patchUrl = `${apiBaseUrl}/repos/${encodeURIComponent(options.owner)}/${encodeURIComponent(options.repo)}/issues/comments/${existingCommentId}`;
    const patchRes = await fetchImpl(patchUrl, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ body: bodyText }),
    });
    if (!patchRes.ok) {
      const detail = redactSecret(
        (await patchRes.text().catch(() => '')).slice(0, 500),
        options.token
      );
      throw new Error(
        `Failed to update sticky comment ${existingCommentId} (${patchRes.status} ${patchRes.statusText})${detail ? `: ${detail}` : ''}`
      );
    }
    return 'updated';
  }

  const createUrl = `${apiBaseUrl}/repos/${encodeURIComponent(options.owner)}/${encodeURIComponent(options.repo)}/issues/${options.prNumber}/comments`;
  const createRes = await fetchImpl(createUrl, {
    method: 'POST',
    headers,
    body: JSON.stringify({ body: bodyText }),
  });
  if (!createRes.ok) {
    const detail = redactSecret(
      (await createRes.text().catch(() => '')).slice(0, 500),
      options.token
    );
    throw new Error(
      `Failed to create sticky comment on PR #${options.prNumber} (${createRes.status} ${createRes.statusText})${detail ? `: ${detail}` : ''}`
    );
  }
  return 'created';
}

/**
 * Appends key/value outputs to `GITHUB_OUTPUT` using collision-safe random heredoc delimiters.
 */
export function writeGitHubOutputs(
  outputFile: string,
  outputs: Record<string, string>
): void {
  const chunks: string[] = [];
  for (const [key, value] of Object.entries(outputs)) {
    if (!/^[A-Za-z0-9_-]+$/.test(key)) {
      throw new Error(`Invalid GitHub output key: "${key}"`);
    }
    let delimiter = `ghadelimiter_${crypto.randomBytes(16).toString('hex')}`;
    while (value.includes(delimiter)) {
      delimiter = `ghadelimiter_${crypto.randomBytes(16).toString('hex')}`;
    }
    chunks.push(`${key}<<${delimiter}\n${value}\n${delimiter}\n`);
  }
  fs.appendFileSync(outputFile, chunks.join(''), 'utf8');
}

export async function runAction(options: RunActionOptions = {}): Promise<ActionResult> {
  const env = options.env ?? process.env;
  const inputs = parseActionInputs(env);
  const apiBaseUrl = options.apiBaseUrl ?? env.GITHUB_API_URL ?? DEFAULT_GITHUB_API_URL;
  const triageRunner = options.triageRunner ?? runTriage;
  const mergeQueueRunner = options.mergeQueueRunner ?? checkAgainstMergeQueue;

  try {
    if (inputs.mode === 'check-queue') {
      const mqReport = await mergeQueueRunner({
        owner: inputs.owner,
        repo: inputs.repo,
        token: inputs.token,
        prNumber: inputs.prNumber!,
        baseRef: inputs.baseRefs[0],
        repoDir: inputs.workingDirectory,
        timeBudgetMs: inputs.timeBudgetMs,
        ciMode: true,
        fetch: options.fetch,
      });

      const reportDir = fs.mkdtempSync(
        path.join(options.outputDir ?? os.tmpdir(), 'pr-triage-report-')
      );
      const reportPath = path.join(reportDir, 'report.json');
      fs.writeFileSync(reportPath, `${JSON.stringify(mqReport, null, 2)}\n`, 'utf8');

      const baseConflicts = mqReport.candidateBaseEvaluation.status === 'conflict' ? 1 : 0;
      const crossConflicts = mqReport.pairwiseChecks.filter(
        (c) => c.evaluation.status === 'conflict'
      ).length;
      const metrics: ReportMetrics = {
        partial: false,
        totalPrs: 1 + mqReport.queueEntries.length,
        baseConflicts,
        crossConflicts,
        mergeTrains: 0,
      };

      const rawMarkdown = formatMergeQueueMarkdown(mqReport);

      let summaryWritten = false;
      const summaryPath = env.GITHUB_STEP_SUMMARY?.trim();
      if (inputs.writeSummary && summaryPath) {
        const safeSummary = truncateToUtf8Bytes(rawMarkdown, GITHUB_STEP_SUMMARY_MAX_BYTES - 1);
        fs.appendFileSync(summaryPath, `${safeSummary}\n`, 'utf8');
        summaryWritten = true;
      }

      let commentAction: 'created' | 'updated' | undefined;
      if (inputs.postComment && inputs.commentPrNumber !== undefined) {
        const commentBody = formatStickyMarkdown(rawMarkdown, GITHUB_COMMENT_MAX_LENGTH);
        commentAction = await upsertStickyComment({
          owner: inputs.owner,
          repo: inputs.repo,
          prNumber: inputs.commentPrNumber,
          token: inputs.token,
          body: commentBody,
          apiBaseUrl,
          fetch: options.fetch,
        });
      }

      const outputPath = env.GITHUB_OUTPUT?.trim();
      if (outputPath) {
        writeGitHubOutputs(outputPath, {
          partial: 'false',
          'total-prs': String(metrics.totalPrs),
          'base-conflicts': String(metrics.baseConflicts),
          'cross-conflicts': String(metrics.crossConflicts),
          'merge-trains': '0',
          'report-path': reportPath,
          'can-enqueue': String(mqReport.canEnqueue),
        });
      }

      return {
        mode: 'check-queue',
        mergeQueueReport: mqReport,
        canEnqueue: mqReport.canEnqueue,
        shouldFail: !mqReport.canEnqueue && inputs.failOnBlocked,
        reportPath,
        metrics,
        summaryWritten,
        commentAction,
      };
    }

    const report = await triageRunner({
      owner: inputs.owner,
      repo: inputs.repo,
      token: inputs.token,
      repoDir: inputs.workingDirectory,
      baseRefs: inputs.baseRefs.length > 0 ? inputs.baseRefs : undefined,
      staleThreshold: inputs.staleThreshold,
      maxFilesPerPR: inputs.maxFilesPerPR,
      timeBudgetMs: inputs.timeBudgetMs,
      ignoreHotFiles: inputs.ignoreHotFiles.length > 0 ? inputs.ignoreHotFiles : undefined,
      ciMode: true,
      fetch: options.fetch,
    });

    const reportDir = fs.mkdtempSync(
      path.join(options.outputDir ?? os.tmpdir(), 'pr-triage-report-')
    );
    const reportPath = path.join(reportDir, 'report.json');
    fs.writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');

    const metrics = computeReportMetrics(report);

    let summaryWritten = false;
    const summaryPath = env.GITHUB_STEP_SUMMARY?.trim();
    if (inputs.writeSummary && summaryPath) {
      const rawSummary = MarkdownFormatter.formatReport(report, {
        maxLength: GITHUB_STEP_SUMMARY_MAX_BYTES,
      });
      const safeSummary = truncateToUtf8Bytes(rawSummary, GITHUB_STEP_SUMMARY_MAX_BYTES - 1);
      fs.appendFileSync(summaryPath, `${safeSummary}\n`, 'utf8');
      summaryWritten = true;
    }

    let commentAction: 'created' | 'updated' | undefined;
    if (inputs.postComment && inputs.commentPrNumber !== undefined) {
      const commentBody = formatStickyComment(report, GITHUB_COMMENT_MAX_LENGTH);
      commentAction = await upsertStickyComment({
        owner: inputs.owner,
        repo: inputs.repo,
        prNumber: inputs.commentPrNumber,
        token: inputs.token,
        body: commentBody,
        apiBaseUrl,
        fetch: options.fetch,
      });
    }

    const outputPath = env.GITHUB_OUTPUT?.trim();
    if (outputPath) {
      writeGitHubOutputs(outputPath, {
        partial: String(metrics.partial),
        'total-prs': String(metrics.totalPrs),
        'base-conflicts': String(metrics.baseConflicts),
        'cross-conflicts': String(metrics.crossConflicts),
        'merge-trains': String(metrics.mergeTrains),
        'report-path': reportPath,
        'can-enqueue': '',
      });
    }

    return {
      mode: 'analyze',
      report,
      reportPath,
      metrics,
      summaryWritten,
      commentAction,
    };
  } catch (err) {
    const rawMessage = err instanceof Error ? err.message : String(err);
    throw new Error(redactSecret(rawMessage, inputs.token));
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
  runAction()
    .then((result) => {
      if (result.shouldFail) {
        process.exitCode = 1;
      }
    })
    .catch((err: unknown) => {
      let message = err instanceof Error ? err.message : String(err);
      for (const secret of [process.env.INPUT_TOKEN, process.env.GITHUB_TOKEN, process.env.GH_TOKEN]) {
        message = redactSecret(message, secret);
      }
      process.stderr.write(`Error: ${message}\n`);
      process.exitCode = 1;
    });
}
