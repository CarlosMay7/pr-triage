import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  GITHUB_COMMENT_MAX_LENGTH,
  GITHUB_STEP_SUMMARY_MAX_BYTES,
} from '../../src/formatters/markdown.js';
import {
  STICKY_COMMENT_MARKER,
  computeReportMetrics,
  formatStickyComment,
  parseActionInputs,
  redactSecret,
  runAction,
  truncateToUtf8Bytes,
  upsertStickyComment,
  writeGitHubOutputs,
} from '../../src/action/index.js';
import type { PRDiagnostics, TriageReport } from '../../src/types.js';

function makeDiag(prNumber: number, title: string, conflict = false): PRDiagnostics {
  return {
    prNumber,
    title,
    author: 'tester',
    headRepo: 'org/repo',
    headRefName: `pr-${prNumber}`,
    baseRefName: 'main',
    headSha: prNumber.toString(16).padStart(40, '0'),
    baseEvaluation: conflict
      ? {
          status: 'conflict',
          treeOid: 'a'.repeat(40),
          conflicts: [
            {
              paths: ['src/index.ts'],
              rawType: 'CONFLICT (content)',
              category: 'content',
              message: 'CONFLICT (content): Merge conflict in src/index.ts',
            },
          ],
        }
      : { status: 'clean', treeOid: 'b'.repeat(40) },
    isNoOp: false,
    includesCommitsOfPRs: [],
    subsumedByPRs: [],
    identicalTreePRs: [],
    commitsBehindBase: 0,
    commitsAheadOfBase: 1,
    isStale: false,
  };
}

function makeReport(diagnostics: PRDiagnostics[]): TriageReport {
  return {
    repo: 'org/repo',
    toolVersion: '0.1.0',
    timestamp: '2026-12-21T00:00:00.000Z',
    gitVersion: 'git version 2.45.0',
    gitExecutionMode: 'native-trees-2.45+',
    effectiveGitConfig: {
      'gc.auto': '0',
      'merge.directoryRenames': 'conflict',
      'core.quotePath': 'false',
    },
    assumedMergeMethod: 'merge',
    executionTimeMs: 120,
    partial: false,
    skippedPRs: [],
    reportsByBase: {
      main: {
        baseRefName: 'main',
        baseSha: 'c'.repeat(40),
        baseTreeOid: 'd'.repeat(40),
        diagnostics,
        pairMatrix: [
          {
            prA: 1,
            prB: 2,
            status: {
              state: 'evaluated',
              evaluation: {
                status: 'conflict',
                treeOid: 'e'.repeat(40),
                conflicts: [
                  {
                    paths: ['src/shared.ts'],
                    rawType: 'CONFLICT (content)',
                    category: 'content',
                    message: 'CONFLICT (content): Merge conflict in src/shared.ts',
                  },
                ],
              },
            },
          },
        ],
        mergeTrains: [
          {
            groupId: 'train-0001',
            baseRefName: 'main',
            orderedPrNumbers: [1],
            combinedTreeOid: 'f'.repeat(40),
            verifiedByRealCommitChain: true,
            touchedFilesCount: 1,
          },
        ],
      },
    },
  };
}

function jsonResponse(body: unknown, status = 200, statusText = 'OK', headers?: Record<string, string>): Response {
  return new Response(typeof body === 'string' ? body : JSON.stringify(body), {
    status,
    statusText,
    headers: { 'Content-Type': 'application/json', ...headers },
  });
}

describe('GitHub Action runner', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-triage-action-test-'));
  });

  afterEach(() => {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // Ignore Windows temp cleanup errors
    }
  });

  describe('parseActionInputs', () => {
    it('parses defaults from GITHUB_TOKEN and GITHUB_REPOSITORY', () => {
      const inputs = parseActionInputs({
        GITHUB_TOKEN: 'ghs_default',
        GITHUB_REPOSITORY: 'org/repo',
      });
      expect(inputs).toEqual({
        mode: 'analyze',
        prNumber: undefined,
        failOnBlocked: true,
        token: 'ghs_default',
        owner: 'org',
        repo: 'repo',
        baseRefs: [],
        staleThreshold: 10,
        maxFilesPerPR: 500,
        timeBudgetMs: 60_000,
        ignoreHotFiles: [],
        writeSummary: true,
        postComment: false,
        commentPrNumber: undefined,
        workingDirectory: path.resolve('.'),
      });
    });

    it('parses explicit inputs including comma/newline lists and comment PR number', () => {
      const inputs = parseActionInputs({
        INPUT_TOKEN: 'ghs_custom',
        INPUT_REPOSITORY: 'acme/app',
        INPUT_BASE_BRANCHES: 'main, develop\nrelease/v1, main',
        INPUT_STALE_THRESHOLD: '3',
        INPUT_MAX_FILES_PER_PR: '250',
        INPUT_TIME_BUDGET_MS: '15000',
        INPUT_IGNORE_HOT_FILES: 'pnpm-lock.yaml, CHANGELOG.md',
        INPUT_WRITE_SUMMARY: 'false',
        INPUT_POST_COMMENT: 'true',
        INPUT_COMMENT_PR_NUMBER: '42',
        INPUT_WORKING_DIRECTORY: 'sub/dir',
      });
      expect(inputs.baseRefs).toEqual(['main', 'develop', 'release/v1']);
      expect(inputs.ignoreHotFiles).toEqual(['pnpm-lock.yaml', 'CHANGELOG.md']);
      expect(inputs.writeSummary).toBe(false);
      expect(inputs.postComment).toBe(true);
      expect(inputs.commentPrNumber).toBe(42);
      expect(inputs.workingDirectory).toBe(path.resolve('sub/dir'));
    });

    it('rejects missing token, invalid repository, invalid numbers, and missing comment-pr-number', () => {
      expect(() => parseActionInputs({ GITHUB_REPOSITORY: 'org/repo' })).toThrow(/token/i);
      expect(() => parseActionInputs({ INPUT_TOKEN: 't', INPUT_REPOSITORY: '../bad' })).toThrow(
        /repository/i
      );
      expect(() =>
        parseActionInputs({ INPUT_TOKEN: 't', INPUT_REPOSITORY: 'a/b', INPUT_STALE_THRESHOLD: '-1' })
      ).toThrow(/stale-threshold/);
      expect(() =>
        parseActionInputs({ INPUT_TOKEN: 't', INPUT_REPOSITORY: 'a/b', INPUT_MAX_FILES_PER_PR: '0' })
      ).toThrow(/max-files-per-pr/);
      expect(() =>
        parseActionInputs({ INPUT_TOKEN: 't', INPUT_REPOSITORY: 'a/b', INPUT_WRITE_SUMMARY: 'maybe' })
      ).toThrow(/write-summary/);
      expect(() =>
        parseActionInputs({ INPUT_TOKEN: 't', INPUT_REPOSITORY: 'a/b', INPUT_POST_COMMENT: 'true' })
      ).toThrow(/comment-pr-number/);
    });
  });

  describe('UTF-8 truncation and sticky comment limits', () => {
    it('truncates multi-byte UTF-8 content strictly within maxBytes and balances <details>', () => {
      const content = `<details>\n<summary>Test</summary>\n${'🚦ñé日 '.repeat(200)}\n</details>\n`;
      const maxBytes = 400;
      const truncated = truncateToUtf8Bytes(content, maxBytes);

      expect(Buffer.byteLength(truncated, 'utf8')).toBeLessThanOrEqual(maxBytes);
      expect(truncated).not.toContain('\uFFFD');
      expect(truncated).toContain('truncated');
      const opens = (truncated.match(/<details>/g) ?? []).length;
      const closes = (truncated.match(/<\/details>/g) ?? []).length;
      expect(closes).toBe(opens);
    });

    it('formats sticky comment with marker strictly <= 65,536 chars for oversized reports', () => {
      const hugeDiags = Array.from({ length: 600 }, (_, i) =>
        makeDiag(i + 1, `PR title with detail ${'x'.repeat(120)} #${i + 1}`)
      );
      const report = makeReport(hugeDiags);
      const comment = formatStickyComment(report, GITHUB_COMMENT_MAX_LENGTH);

      expect(comment.startsWith(`${STICKY_COMMENT_MARKER}\n`)).toBe(true);
      expect(comment.length).toBeLessThanOrEqual(GITHUB_COMMENT_MAX_LENGTH);
      expect(comment).toContain('truncated');
    });
  });

  describe('upsertStickyComment', () => {
    it('creates a sticky comment via POST when none exists', async () => {
      const mockFetch = vi
        .fn<typeof globalThis.fetch>()
        .mockResolvedValueOnce(jsonResponse([{ id: 10, body: 'unrelated comment' }]))
        .mockResolvedValueOnce(jsonResponse({ id: 11 }, 201, 'Created'));

      const action = await upsertStickyComment({
        owner: 'org',
        repo: 'repo',
        prNumber: 7,
        token: 'ghs_secret',
        body: `${STICKY_COMMENT_MARKER}\nhello`,
        fetch: mockFetch,
      });

      expect(action).toBe('created');
      expect(mockFetch).toHaveBeenCalledTimes(2);
      expect(mockFetch.mock.calls[1][0]).toBe(
        'https://api.github.com/repos/org/repo/issues/7/comments'
      );
      expect(mockFetch.mock.calls[1][1]?.method).toBe('POST');
    });

    it('finds and updates an existing sticky comment on page 2 via PATCH', async () => {
      const page1 = Array.from({ length: 100 }, (_, i) => ({
        id: i + 1,
        body: `noise ${i}`,
      }));
      const mockFetch = vi
        .fn<typeof globalThis.fetch>()
        .mockResolvedValueOnce(
          jsonResponse(page1, 200, 'OK', {
            link: '<https://api.github.com/repos/org/repo/issues/7/comments?page=2>; rel="next"',
          })
        )
        .mockResolvedValueOnce(
          jsonResponse([{ id: 555, body: `${STICKY_COMMENT_MARKER}\nold body` }])
        )
        .mockResolvedValueOnce(jsonResponse({ id: 555 }));

      const action = await upsertStickyComment({
        owner: 'org',
        repo: 'repo',
        prNumber: 7,
        token: 'ghs_secret',
        body: `${STICKY_COMMENT_MARKER}\nnew body`,
        fetch: mockFetch,
      });

      expect(action).toBe('updated');
      expect(mockFetch).toHaveBeenCalledTimes(3);
      expect(mockFetch.mock.calls[2][0]).toBe(
        'https://api.github.com/repos/org/repo/issues/comments/555'
      );
      expect(mockFetch.mock.calls[2][1]?.method).toBe('PATCH');
    });

    it('redacts token from REST API error messages', async () => {
      const secret = 'ghs_super_secret_token_xyz';
      const mockFetch = vi
        .fn<typeof globalThis.fetch>()
        .mockResolvedValueOnce(jsonResponse(`Unauthorized using ${secret}`, 401, 'Unauthorized'));

      await expect(
        upsertStickyComment({
          owner: 'org',
          repo: 'repo',
          prNumber: 7,
          token: secret,
          body: `${STICKY_COMMENT_MARKER}\nbody`,
          fetch: mockFetch,
        })
      ).rejects.toThrow(/Unauthorized using \*\*\*/);
    });
  });

  describe('writeGitHubOutputs and redactSecret', () => {
    it('writes outputs with collision-safe random delimiters and rejects invalid keys', () => {
      const outputFile = path.join(tmpDir, 'github_output.txt');
      writeGitHubOutputs(outputFile, {
        partial: 'false',
        'total-prs': '3',
        note: 'line1\nline2',
      });

      const content = fs.readFileSync(outputFile, 'utf8');
      expect(content).toMatch(/partial<<ghadelimiter_[0-9a-f]{32}\nfalse\nghadelimiter_[0-9a-f]{32}\n/);
      expect(content).toContain('line1\nline2');
      expect(() => writeGitHubOutputs(outputFile, { 'bad=key': 'x' })).toThrow(/Invalid GitHub output key/);
    });

    it('redacts secrets containing regex metacharacters', () => {
      expect(redactSecret('err: tok+1$2[3]', 'tok+1$2[3]')).toBe('err: ***');
    });
  });

  describe('runAction end-to-end', () => {
    it('writes JSON report, bounded step summary (<= 1 MiB), sticky comment, and GITHUB_OUTPUT', async () => {
      const summaryFile = path.join(tmpDir, 'step_summary.md');
      const outputFile = path.join(tmpDir, 'github_output.txt');
      const report = makeReport([makeDiag(1, 'feat: one'), makeDiag(2, 'feat: two', true)]);

      const triageRunner = vi.fn(async () => report);
      const mockFetch = vi
        .fn<typeof globalThis.fetch>()
        .mockResolvedValueOnce(jsonResponse([]))
        .mockResolvedValueOnce(jsonResponse({ id: 99 }, 201, 'Created'));

      const result = await runAction({
        env: {
          INPUT_TOKEN: 'ghs_tok',
          INPUT_REPOSITORY: 'org/repo',
          INPUT_WRITE_SUMMARY: 'true',
          INPUT_POST_COMMENT: 'true',
          INPUT_COMMENT_PR_NUMBER: '9',
          GITHUB_STEP_SUMMARY: summaryFile,
          GITHUB_OUTPUT: outputFile,
        },
        outputDir: tmpDir,
        triageRunner,
        fetch: mockFetch,
      });

      expect(triageRunner).toHaveBeenCalledWith(expect.objectContaining({ ciMode: true }));
      expect(result.summaryWritten).toBe(true);
      expect(result.commentAction).toBe('created');
      expect(result.metrics).toEqual(computeReportMetrics(report));
      expect(result.metrics).toEqual({
        partial: false,
        totalPrs: 2,
        baseConflicts: 1,
        crossConflicts: 1,
        mergeTrains: 1,
      });

      const savedReport = JSON.parse(fs.readFileSync(result.reportPath, 'utf8')) as TriageReport;
      expect(savedReport.repo).toBe('org/repo');

      const summaryBytes = fs.readFileSync(summaryFile);
      expect(summaryBytes.byteLength).toBeLessThanOrEqual(GITHUB_STEP_SUMMARY_MAX_BYTES);
      const summaryText = summaryBytes.toString('utf8');
      expect(summaryText).toContain('org/repo');
      expect(summaryText).toContain('**Git 2.45.0**');
      expect(summaryText).not.toMatch(/Git\s+git\s+version/i);
      expect(summaryText).toContain('## Base Branch: `main`');
      expect(summaryText).toContain('Batch 1 (train-0001)</b>: 1 PR ');

      const outputsText = fs.readFileSync(outputFile, 'utf8');
      expect(outputsText).toContain('total-prs<<');
      expect(outputsText).toContain('base-conflicts<<');
      expect(outputsText).toContain('cross-conflicts<<');
      expect(outputsText).toContain('merge-trains<<');
      expect(outputsText).toContain(result.reportPath);
    });

    it('redacts token when triageRunner throws', async () => {
      const secret = 'ghs_leak_me_12345';
      await expect(
        runAction({
          env: {
            INPUT_TOKEN: secret,
            INPUT_REPOSITORY: 'org/repo',
          },
          outputDir: tmpDir,
          triageRunner: async () => {
            throw new Error(`GraphQL exploded with ${secret}`);
          },
        })
      ).rejects.toThrow('GraphQL exploded with ***');
    });

    it('supports mode=check-queue with sticky comment, summary, outputs, and fail-on-blocked', async () => {
      const summaryFile = path.join(tmpDir, 'mq-summary.md');
      const outputFile = path.join(tmpDir, 'mq-output.txt');
      fs.writeFileSync(summaryFile, '', 'utf8');
      fs.writeFileSync(outputFile, '', 'utf8');

      const mockFetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
        if ((init?.method ?? 'GET') === 'GET') {
          return jsonResponse([]);
        }
        return jsonResponse({ id: 777 }, 201, 'Created');
      }) as unknown as typeof globalThis.fetch;

      const mergeQueueRunner = vi.fn(async () => ({
        repo: 'org/repo',
        branch: 'Dev',
        baseSha: '1'.repeat(40),
        baseTreeOid: '2'.repeat(40),
        gitVersion: 'git version 2.45.0',
        gitExecutionMode: 'native-trees-2.45+' as const,
        executionTimeMs: 95,
        queueEnabled: true,
        candidate: {
          number: 42,
          title: 'Add billing endpoint',
          author: 'dev',
          headRepo: 'org/repo',
          headRefName: 'feat/billing',
          headSha: '3'.repeat(40),
          baseRefName: 'Dev',
          baseSha: '1'.repeat(40),
          draft: false,
          updatedAt: '2026-12-21T00:00:00Z',
        },
        candidateBaseEvaluation: { status: 'clean' as const, treeOid: '4'.repeat(40) },
        candidateIsNoOp: false,
        alreadyInQueue: false,
        queueEntries: [
          {
            position: 1,
            state: 'QUEUED',
            prNumber: 40,
            title: 'Refactor auth',
            headSha: '5'.repeat(40),
            baseEvaluation: { status: 'clean' as const, treeOid: '6'.repeat(40) },
          },
        ],
        pairwiseChecks: [
          {
            queuePrNumber: 40,
            position: 1,
            evaluation: {
              status: 'conflict' as const,
              treeOid: '7'.repeat(40),
              conflicts: [
                {
                  paths: ['src/auth.ts'],
                  rawType: 'CONFLICT (content)',
                  category: 'content' as const,
                  message: 'Merge conflict in src/auth.ts',
                },
              ],
            },
          },
        ],
        cumulativeQueueEvaluation: {
          status: 'conflict' as const,
          treeOid: '7'.repeat(40),
          conflicts: [
            {
              paths: ['src/auth.ts'],
              rawType: 'CONFLICT (content)',
              category: 'content' as const,
              message: 'Merge conflict in src/auth.ts',
            },
          ],
        },
        canEnqueue: false,
        blockingReasons: ['Conflicts with queued PR #40 (position 1) in src/auth.ts'],
      }));

      const result = await runAction({
        env: {
          INPUT_MODE: 'check-queue',
          INPUT_PR_NUMBER: '42',
          INPUT_BASE_BRANCHES: 'Dev',
          INPUT_TOKEN: 'ghs_mq_token',
          INPUT_REPOSITORY: 'org/repo',
          INPUT_WRITE_SUMMARY: 'true',
          INPUT_POST_COMMENT: 'true',
          INPUT_FAIL_ON_BLOCKED: 'true',
          GITHUB_STEP_SUMMARY: summaryFile,
          GITHUB_OUTPUT: outputFile,
        },
        outputDir: tmpDir,
        fetch: mockFetch,
        mergeQueueRunner,
      });

      expect(mergeQueueRunner).toHaveBeenCalledWith(
        expect.objectContaining({ prNumber: 42, baseRef: 'Dev', ciMode: true })
      );
      expect(result.mode).toBe('check-queue');
      expect(result.canEnqueue).toBe(false);
      expect(result.shouldFail).toBe(true);
      expect(result.summaryWritten).toBe(true);
      expect(result.commentAction).toBe('created');

      const summaryText = fs.readFileSync(summaryFile, 'utf8');
      expect(summaryText).toContain('Merge Queue Pre-Check: PR #42');
      expect(summaryText).toContain('Blocked');
      expect(summaryText).toContain('`src/auth.ts`');

      const outputsText = fs.readFileSync(outputFile, 'utf8');
      expect(outputsText).toContain('can-enqueue<<');
      expect(outputsText).toContain('\nfalse\n');
    });

    it('validates check-queue required inputs', () => {
      expect(() =>
        parseActionInputs({
          INPUT_MODE: 'check-queue',
          INPUT_TOKEN: 'tok',
          INPUT_REPOSITORY: 'org/repo',
        })
      ).toThrow(/pr-number/);

      expect(() =>
        parseActionInputs({
          INPUT_MODE: 'check-queue',
          INPUT_PR_NUMBER: '42',
          INPUT_BASE_BRANCHES: 'main,Dev',
          INPUT_TOKEN: 'tok',
          INPUT_REPOSITORY: 'org/repo',
        })
      ).toThrow(/Only a single branch/);
    });
  });
});
