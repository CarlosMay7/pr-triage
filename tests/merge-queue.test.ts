import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { GitFixture } from './helpers/git-fixture.js';
import { GitRunner, type GitExecutionMode } from '../src/core/git-runner.js';
import {
  checkAgainstMergeQueue,
} from '../src/merge-queue.js';
import { formatMergeQueueConsole, formatMergeQueueMarkdown } from '../src/formatters/merge-queue.js';
import { parseCliArgs } from '../src/cli/index.js';

interface MockPrSpec {
  number: number;
  title: string;
  headRefName: string;
  headSha: string;
  baseRefName?: string;
  baseSha: string;
}

function createMockGraphQLFetch(params: {
  candidate: MockPrSpec;
  mergeQueueEnabled: boolean;
  queueEntries: Array<{ position: number; state: string; pr: MockPrSpec }>;
}): typeof globalThis.fetch {
  return (async (_input: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as {
      query?: string;
      variables?: Record<string, unknown>;
    };

    const toPrNode = (pr: MockPrSpec) => ({
      number: pr.number,
      title: pr.title,
      author: { login: 'octocat' },
      headRepository: { nameWithOwner: 'owner/repo' },
      headRepositoryOwner: { login: 'owner' },
      headRefName: pr.headRefName,
      headRefOid: pr.headSha,
      baseRefName: pr.baseRefName ?? 'main',
      baseRefOid: pr.baseSha,
      isDraft: false,
      updatedAt: '2026-12-21T00:00:00Z',
    });

    if (body.query?.includes('FetchPullRequestByNumber')) {
      return new Response(
        JSON.stringify({
          data: {
            repository: {
              pullRequest: toPrNode(params.candidate),
            },
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }

    if (body.query?.includes('FetchMergeQueueEntries')) {
      return new Response(
        JSON.stringify({
          data: {
            repository: {
              mergeQueue: params.mergeQueueEnabled
                ? {
                    entries: {
                      pageInfo: { hasNextPage: false, endCursor: null },
                      nodes: params.queueEntries.map((entry) => ({
                        position: entry.position,
                        state: entry.state,
                        pullRequest: toPrNode(entry.pr),
                      })),
                    },
                  }
                : null,
            },
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }

    return new Response(JSON.stringify({ errors: [{ message: 'Unexpected query' }] }), {
      status: 400,
    });
  }) as typeof globalThis.fetch;
}

describe('GitHub Merge Queue Pre-Check (checkAgainstMergeQueue)', () => {
  let fixture: GitFixture;
  let bareOriginDir: string;

  beforeEach(() => {
    fixture = new GitFixture();
    bareOriginDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-triage-mq-origin-'));
    execFileSync('git', ['init', '--bare', bareOriginDir], { stdio: 'ignore' });
    fixture.git(['remote', 'add', 'origin', bareOriginDir]);
  });

  afterEach(() => {
    fixture.dispose();
    fs.rmSync(bareOriginDir, { recursive: true, force: true });
  });

  function pushPrRef(branchName: string, prNumber: number): string {
    const sha = fixture.getRevParse(branchName);
    fixture.git(['push', 'origin', `${branchName}:refs/pull/${prNumber}/head`]);
    return sha;
  }

  it('handles disabled merge queue gracefully and checks candidate against base', async () => {
    const baseSha = fixture.commitFile('README.md', 'hello\n', 'init');
    fixture.git(['push', 'origin', 'main']);

    fixture.createBranch('feat-clean', 'main');
    fixture.checkout('feat-clean');
    const candSha = fixture.commitFile('feature.ts', 'export const ok = true;\n', 'add feature');
    pushPrRef('feat-clean', 42);
    fixture.checkout('main');

    const report = await checkAgainstMergeQueue({
      owner: 'owner',
      repo: 'repo',
      token: 'ghp_test_token',
      prNumber: 42,
      repoDir: fixture.dir,
      fetch: createMockGraphQLFetch({
        candidate: { number: 42, title: 'Add feature', headRefName: 'feat-clean', headSha: candSha, baseSha },
        mergeQueueEnabled: false,
        queueEntries: [],
      }),
    });

    expect(report.queueEnabled).toBe(false);
    expect(report.canEnqueue).toBe(true);
    expect(report.queueEntries).toEqual([]);
    expect(report.pairwiseChecks).toEqual([]);
    expect(report.cumulativeQueueEvaluation).toBeNull();
    expect(report.blockingReasons).toEqual([]);

    const md = formatMergeQueueMarkdown(report);
    expect(md).toContain('Ready to enqueue');
    expect(md).toContain('Merge Queue is not enabled');
  });

  it('approves candidate when clean against base and active queue entries, keeping isolation intact', async () => {
    const baseSha = fixture.commitFile('base.txt', 'base\n', 'init');
    fixture.git(['push', 'origin', 'main']);

    fixture.createBranch('q1', 'main');
    fixture.checkout('q1');
    const q1Sha = fixture.commitFile('q1.ts', 'export const q1 = 1;\n', 'q1');
    pushPrRef('q1', 10);

    fixture.createBranch('q2', 'main');
    fixture.checkout('q2');
    const q2Sha = fixture.commitFile('q2.ts', 'export const q2 = 2;\n', 'q2');
    pushPrRef('q2', 11);

    fixture.createBranch('cand', 'main');
    fixture.checkout('cand');
    const candSha = fixture.commitFile('cand.ts', 'export const c = 3;\n', 'cand');
    pushPrRef('cand', 12);
    fixture.checkout('main');

    const configBefore = fixture.readConfigFile();

    const report = await checkAgainstMergeQueue({
      owner: 'owner',
      repo: 'repo',
      token: 'ghp_test_token',
      prNumber: 12,
      repoDir: fixture.dir,
      fetch: createMockGraphQLFetch({
        candidate: { number: 12, title: 'Candidate PR', headRefName: 'cand', headSha: candSha, baseSha },
        mergeQueueEnabled: true,
        queueEntries: [
          { position: 1, state: 'QUEUED', pr: { number: 10, title: 'Q1', headRefName: 'q1', headSha: q1Sha, baseSha } },
          { position: 2, state: 'QUEUED', pr: { number: 11, title: 'Q2', headRefName: 'q2', headSha: q2Sha, baseSha } },
        ],
      }),
    });

    expect(report.queueEnabled).toBe(true);
    expect(report.canEnqueue).toBe(true);
    expect(report.pairwiseChecks).toHaveLength(2);
    expect(report.pairwiseChecks.every((c) => c.evaluation.status === 'clean')).toBe(true);
    expect(report.cumulativeQueueEvaluation?.status).toBe('clean');
    expect(report.blockingReasons).toEqual([]);

    // Isolation check: .git/config unchanged and refs/triage/* cleaned up
    expect(fixture.readConfigFile()).toBe(configBefore);
    expect(fixture.git(['for-each-ref', 'refs/triage/'])).toBe('');

    const consoleOut = formatMergeQueueConsole(report);
    expect(consoleOut).toContain('READY TO ENQUEUE');
  });

  it('blocks candidate on direct pairwise conflict with a queued PR', async () => {
    const baseSha = fixture.commitFile('src/auth.ts', 'export const mode = "cookie";\n', 'init');
    fixture.git(['push', 'origin', 'main']);

    fixture.createBranch('q1', 'main');
    fixture.checkout('q1');
    const q1Sha = fixture.commitFile('other.ts', 'export const x = 1;\n', 'q1');
    pushPrRef('q1', 20);

    fixture.createBranch('q2', 'main');
    fixture.checkout('q2');
    const q2Sha = fixture.commitFile('src/auth.ts', 'export const mode = "jwt";\n', 'q2 auth');
    pushPrRef('q2', 21);

    fixture.createBranch('cand', 'main');
    fixture.checkout('cand');
    const candSha = fixture.commitFile('src/auth.ts', 'export const mode = "oauth";\n', 'cand auth');
    pushPrRef('cand', 22);
    fixture.checkout('main');

    const report = await checkAgainstMergeQueue({
      owner: 'owner',
      repo: 'repo',
      token: 'ghp_test_token',
      prNumber: 22,
      repoDir: fixture.dir,
      fetch: createMockGraphQLFetch({
        candidate: { number: 22, title: 'OAuth mode', headRefName: 'cand', headSha: candSha, baseSha },
        mergeQueueEnabled: true,
        queueEntries: [
          { position: 1, state: 'QUEUED', pr: { number: 20, title: 'Other', headRefName: 'q1', headSha: q1Sha, baseSha } },
          { position: 2, state: 'QUEUED', pr: { number: 21, title: 'JWT mode', headRefName: 'q2', headSha: q2Sha, baseSha } },
        ],
      }),
    });

    expect(report.canEnqueue).toBe(false);
    expect(report.pairwiseChecks[0].evaluation.status).toBe('clean');
    expect(report.pairwiseChecks[1].evaluation.status).toBe('conflict');
    expect(report.blockingReasons.some((r) => r.includes('#21') && r.includes('src/auth.ts'))).toBe(true);

    const md = formatMergeQueueMarkdown(report);
    expect(md).toContain('Blocked');
    expect(md).toContain('`src/auth.ts`');
  });

  it('catches cooperative non-transitive conflict against the combined queue tail (and works in commit-tree fallback)', async () => {
    fixture.commitFile('src/foo/x.ts', 'export const x = 1;\n', 'init x');
    const baseSha = fixture.commitFile('src/foo/y.ts', 'export const y = 2;\n', 'init y');
    fixture.git(['push', 'origin', 'main']);

    // Q1 moves x.ts to src/bar/
    fixture.createBranch('q1', 'main');
    fixture.checkout('q1');
    const q1Sha = fixture.renameFile('src/foo/x.ts', 'src/bar/x.ts', 'move x');
    pushPrRef('q1', 30);

    // Q2 moves y.ts to src/bar/ (together Q1 + Q2 empty src/foo/)
    fixture.createBranch('q2', 'main');
    fixture.checkout('q2');
    const q2Sha = fixture.renameFile('src/foo/y.ts', 'src/bar/y.ts', 'move y');
    pushPrRef('q2', 31);

    // Candidate adds src/foo/new.ts
    fixture.createBranch('cand', 'main');
    fixture.checkout('cand');
    const candSha = fixture.commitFile('src/foo/new.ts', 'export const z = 3;\n', 'add new in foo');
    pushPrRef('cand', 32);
    fixture.checkout('main');

    const version = await new GitRunner(fixture.dir).getVersion();
    const modesToTest: GitExecutionMode[] =
      version.mode === 'native-trees-2.45+'
        ? ['native-trees-2.45+', 'commit-tree-fallback-2.40+']
        : ['commit-tree-fallback-2.40+'];

    for (const mode of modesToTest) {
      const report = await checkAgainstMergeQueue({
        owner: 'owner',
        repo: 'repo',
        token: 'ghp_test_token',
        prNumber: 32,
        repoDir: fixture.dir,
        executionMode: mode,
        fetch: createMockGraphQLFetch({
          candidate: { number: 32, title: 'Add new.ts', headRefName: 'cand', headSha: candSha, baseSha },
          mergeQueueEnabled: true,
          queueEntries: [
            { position: 1, state: 'QUEUED', pr: { number: 30, title: 'Move x', headRefName: 'q1', headSha: q1Sha, baseSha } },
            { position: 2, state: 'QUEUED', pr: { number: 31, title: 'Move y', headRefName: 'q2', headSha: q2Sha, baseSha } },
          ],
        }),
      });

      // Clean individually against base and against Q1 and Q2 pairwise
      expect(report.candidateBaseEvaluation.status).toBe('clean');
      expect(report.pairwiseChecks.every((c) => c.evaluation.status === 'clean')).toBe(true);
      // Fails cumulatively at the tail of the queue!
      expect(report.cumulativeQueueEvaluation?.status).toBe('conflict');
      expect(report.canEnqueue).toBe(false);
      expect(report.blockingReasons.some((r) => r.includes('Cooperative conflict'))).toBe(true);
    }
  });

  it('parses CLI args for check-queue command', () => {
    const parsed = parseCliArgs(['check-queue', '--pr', '42', '--base', 'main', '--format', 'json']);
    expect(parsed.kind).toBe('check-queue');
    if (parsed.kind === 'check-queue') {
      expect(parsed.options.prNumber).toBe(42);
      expect(parsed.options.baseRef).toBe('main');
      expect(parsed.options.format).toBe('json');
    }

    expect(() => parseCliArgs(['check-queue'])).toThrow(/--pr/);
    expect(() => parseCliArgs(['check-queue', '--pr', '0'])).toThrow(/Invalid value for --pr/);
    expect(() => parseCliArgs(['analyze', '--pr', '42'])).toThrow(/only supported with the "check-queue"/);
  });
});
