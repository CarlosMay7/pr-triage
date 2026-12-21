import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { GitFixture } from './helpers/git-fixture.js';
import { GitSandbox } from '../src/core/git-sandbox.js';
import { GitRunner } from '../src/core/git-runner.js';
import { BatchMergeCoordinator, MergeTask } from '../src/core/batch-merge.js';
import { TriageAnalyzer } from '../src/core/analyzer.js';
import { MergeTrainGrouper } from '../src/core/train-grouper.js';
import { PullRequestRef } from '../src/types.js';

describe('Performance, Worker Pool & Time Budget', () => {
  let fixture: GitFixture;
  let sandbox: GitSandbox;
  let runner: GitRunner;

  beforeEach(() => {
    fixture = new GitFixture();
    sandbox = new GitSandbox({ repoDir: fixture.dir });
    runner = new GitRunner(fixture.dir, sandbox);
  });

  afterEach(() => {
    sandbox.dispose();
    fixture.dispose();
  });

  it('produces identical results for concurrency 1, 2, and 4 with mixed clean, conflict, and crashing tasks', async () => {
    fixture.commitFile('shared.txt', 'base line\n', 'initial');
    fixture.commitFile('other.txt', 'other base\n', 'other base');
    const mainSha = fixture.getRevParse('main');

    const shas: Record<string, string> = {};

    // Clean disjoint branches
    for (let i = 1; i <= 4; i++) {
      fixture.createBranch(`clean-${i}`, 'main');
      fixture.checkout(`clean-${i}`);
      fixture.commitFile(`clean-${i}.txt`, `content ${i}\n`, `clean ${i}`);
      shas[`clean-${i}`] = fixture.getRevParse(`clean-${i}`);
    }

    // Conflicting branches on shared.txt
    fixture.createBranch('conf-a', 'main');
    fixture.checkout('conf-a');
    fixture.commitFile('shared.txt', 'version A\n', 'conf a');
    shas['conf-a'] = fixture.getRevParse('conf-a');

    fixture.createBranch('conf-b', 'main');
    fixture.checkout('conf-b');
    fixture.commitFile('shared.txt', 'version B\n', 'conf b');
    shas['conf-b'] = fixture.getRevParse('conf-b');

    fixture.createBranch('conf-c', 'main');
    fixture.checkout('conf-c');
    fixture.commitFile('shared.txt', 'version C\n', 'conf c');
    shas['conf-c'] = fixture.getRevParse('conf-c');

    // Orphan branches (unrelated histories -> exit 128 crash recovery)
    fixture.git(['checkout', '--orphan', 'orphan-1']);
    fixture.commitFile('orphan1.txt', 'detached 1\n', 'orphan 1');
    shas['orphan-1'] = fixture.getRevParse('orphan-1');

    fixture.git(['checkout', '--orphan', 'orphan-2']);
    fixture.commitFile('orphan2.txt', 'detached 2\n', 'orphan 2');
    shas['orphan-2'] = fixture.getRevParse('orphan-2');

    fixture.checkout('main');

    const tasks: MergeTask[] = [
      { id: 't1-clean', base: mainSha, branchA: mainSha, branchB: shas['clean-1'] },
      { id: 't2-crash', branchA: mainSha, branchB: shas['orphan-1'] },
      { id: 't3-conflict', base: mainSha, branchA: shas['conf-a'], branchB: shas['conf-b'] },
      { id: 't4-clean', base: mainSha, branchA: shas['clean-1'], branchB: shas['clean-2'] },
      { id: 't5-crash', branchA: mainSha, branchB: shas['orphan-2'] },
      { id: 't6-conflict', base: mainSha, branchA: shas['conf-b'], branchB: shas['conf-c'] },
      { id: 't7-clean', base: mainSha, branchA: shas['clean-2'], branchB: shas['clean-3'] },
      { id: 't8-clean', base: mainSha, branchA: shas['clean-3'], branchB: shas['clean-4'] },
    ];

    const runWithConcurrency = async (concurrency: number) => {
      const coordinator = new BatchMergeCoordinator({
        cwd: fixture.dir,
        sandbox,
        concurrency,
      });
      return coordinator.evaluateBatch(tasks);
    };

    const res1 = await runWithConcurrency(1);
    const res2 = await runWithConcurrency(2);
    const res4 = await runWithConcurrency(4);

    // Keys preserve deterministic task order across all concurrency levels
    const expectedOrder = tasks.map((t) => t.id);
    expect(Array.from(res1.keys())).toEqual(expectedOrder);
    expect(Array.from(res2.keys())).toEqual(expectedOrder);
    expect(Array.from(res4.keys())).toEqual(expectedOrder);

    // Every task evaluation is strictly identical
    expect(Array.from(res2.entries())).toEqual(Array.from(res1.entries()));
    expect(Array.from(res4.entries())).toEqual(Array.from(res1.entries()));

    // Sanity check statuses
    expect(res1.get('t1-clean')?.status).toBe('clean');
    expect(res1.get('t2-crash')?.status).toBe('error');
    expect(res1.get('t3-conflict')?.status).toBe('conflict');
    expect(res1.get('t4-clean')?.status).toBe('clean');
    expect(res1.get('t5-crash')?.status).toBe('error');
    expect(res1.get('t6-conflict')?.status).toBe('conflict');
    expect(res1.get('t7-clean')?.status).toBe('clean');
    expect(res1.get('t8-clean')?.status).toBe('clean');
  });

  it('avoids O(N^2) per-pair git merge-base calls and caches duplicate lastCiBaseSha distances', async () => {
    const upstreamRepo = 'carlos/pr-triage';
    fixture.commitFile('base.txt', 'v0\n', 'base 0');
    const base0 = fixture.getRevParse('main');
    fixture.commitFile('base.txt', 'v1\n', 'base 1');
    const base1 = fixture.getRevParse('main');

    const prs: PullRequestRef[] = [];
    let prevSha = base1;

    // 6 PRs: PR 1..6 chained in pairs + independent PRs, all sharing the same lastCiBaseSha
    for (let i = 1; i <= 6; i++) {
      const branch = `pr-${i}`;
      const startRef = i % 2 === 0 ? prevSha : 'main';
      fixture.createBranch(branch, startRef);
      fixture.checkout(branch);
      fixture.commitFile(`file-${i}.txt`, `content ${i}\n`, `commit ${i}`);
      const sha = fixture.getRevParse(branch);
      prevSha = sha;

      prs.push({
        number: i,
        title: `PR ${i}`,
        author: 'dev',
        headRepo: upstreamRepo,
        headRefName: branch,
        headSha: sha,
        baseRefName: 'main',
        baseSha: base1,
        draft: false,
        updatedAt: '2026-10-14T00:00:00Z',
        lastCiCommitSha: sha,
        lastCiBaseSha: base0,
      });
    }
    fixture.checkout('main');

    const execSpy = vi.spyOn(runner, 'exec');
    const analyzer = new TriageAnalyzer(runner, sandbox, {
      upstreamRepo,
      staleThreshold: 5,
    });
    const report = await analyzer.analyzeBase('main', prs);

    const mergeBaseCalls = execSpy.mock.calls.filter(([args]) => args[0] === 'merge-base');
    const ciCountCalls = execSpy.mock.calls.filter(
      ([args]) => args[0] === 'rev-list' && args[1] === '--count' && args[2] === `${base0}..${base1}`
    );

    // For PRs strictly ahead of base, zero merge-base spawns are needed
    expect(mergeBaseCalls.length).toBe(0);
    // Shared lastCiBaseSha is computed once instead of 6 times
    expect(ciCountCalls.length).toBe(1);

    // Verify ancestry includes relationships are still accurately detected
    const getDiag = (n: number) => report.diagnostics.find((d) => d.prNumber === n)!;
    expect(getDiag(2).includesCommitsOfPRs).toEqual([1]);
    expect(getDiag(4).includesCommitsOfPRs).toEqual([3]);
    expect(getDiag(6).includesCommitsOfPRs).toEqual([5]);
    expect(getDiag(1).includesCommitsOfPRs).toEqual([]);
    expect(report.partial).toBe(false);
  });

  it('handles degenerate PRs at or behind baseSha accurately for includesCommitsOfPRs', async () => {
    const upstreamRepo = 'carlos/pr-triage';
    fixture.commitFile('base.txt', 'v0\n', 'base 0');
    const base0 = fixture.getRevParse('main');
    fixture.commitFile('base.txt', 'v1\n', 'base 1');
    const base1 = fixture.getRevParse('main');

    // PR 1 points to ancestor of main (commitsAhead=0, != baseSha)
    // PR 2 points to main itself (commitsAhead=0, == baseSha)
    // PR 3 branches off current main (commitsAhead=1, commitsBehind=0 -> includes PR 1 and PR 2)
    fixture.createBranch('pr-3', 'main');
    fixture.checkout('pr-3');
    fixture.commitFile('new.txt', 'new\n', 'pr 3');
    const pr3Sha = fixture.getRevParse('pr-3');
    fixture.checkout('main');

    // PR 4 branches off base0 (commitsAhead=1, commitsBehind=1 -> includes PR 1, NOT PR 2)
    fixture.createBranch('pr-4', base0);
    fixture.checkout('pr-4');
    fixture.commitFile('old-branch.txt', 'old\n', 'pr 4');
    const pr4Sha = fixture.getRevParse('pr-4');
    fixture.checkout('main');

    const prs: PullRequestRef[] = [
      {
        number: 1,
        title: 'At base0',
        author: 'dev',
        headRepo: upstreamRepo,
        headRefName: 'pr-1',
        headSha: base0,
        baseRefName: 'main',
        baseSha: base1,
        draft: false,
        updatedAt: '2026-10-14T00:00:00Z',
      },
      {
        number: 2,
        title: 'At base1',
        author: 'dev',
        headRepo: upstreamRepo,
        headRefName: 'pr-2',
        headSha: base1,
        baseRefName: 'main',
        baseSha: base1,
        draft: false,
        updatedAt: '2026-10-14T00:00:00Z',
      },
      {
        number: 3,
        title: 'From base1',
        author: 'dev',
        headRepo: upstreamRepo,
        headRefName: 'pr-3',
        headSha: pr3Sha,
        baseRefName: 'main',
        baseSha: base1,
        draft: false,
        updatedAt: '2026-10-14T00:00:00Z',
      },
      {
        number: 4,
        title: 'From base0',
        author: 'dev',
        headRepo: upstreamRepo,
        headRefName: 'pr-4',
        headSha: pr4Sha,
        baseRefName: 'main',
        baseSha: base1,
        draft: false,
        updatedAt: '2026-10-14T00:00:00Z',
      },
    ];

    const analyzer = new TriageAnalyzer(runner, sandbox, { upstreamRepo });
    const report = await analyzer.analyzeBase('main', prs);
    const getDiag = (n: number) => report.diagnostics.find((d) => d.prNumber === n)!;

    expect(getDiag(2).includesCommitsOfPRs).toContain(1);
    expect(getDiag(3).includesCommitsOfPRs).toContain(1);
    expect(getDiag(3).includesCommitsOfPRs).toContain(2);
    expect(getDiag(4).includesCommitsOfPRs).toContain(1);
    expect(getDiag(4).includesCommitsOfPRs).not.toContain(2);
  });

  it('returns a partial report without hanging when timeBudgetMs is 0', async () => {
    const upstreamRepo = 'carlos/pr-triage';
    fixture.commitFile('shared.txt', 'line 1\nline 2\n', 'init');
    const mainSha = fixture.getRevParse('main');

    fixture.createBranch('pr-1', 'main');
    fixture.checkout('pr-1');
    fixture.commitFile('shared.txt', 'pr 1\nline 2\n', 'pr 1');
    const pr1Sha = fixture.getRevParse('pr-1');

    fixture.createBranch('pr-2', 'main');
    fixture.checkout('pr-2');
    fixture.commitFile('shared.txt', 'line 1\npr 2\n', 'pr 2');
    const pr2Sha = fixture.getRevParse('pr-2');
    fixture.checkout('main');

    const prs: PullRequestRef[] = [
      {
        number: 1,
        title: 'PR 1',
        author: 'a',
        headRepo: upstreamRepo,
        headRefName: 'pr-1',
        headSha: pr1Sha,
        baseRefName: 'main',
        baseSha: mainSha,
        draft: false,
        updatedAt: '2026-10-14T00:00:00Z',
      },
      {
        number: 2,
        title: 'PR 2',
        author: 'b',
        headRepo: upstreamRepo,
        headRefName: 'pr-2',
        headSha: pr2Sha,
        baseRefName: 'main',
        baseSha: mainSha,
        draft: false,
        updatedAt: '2026-10-14T00:00:00Z',
      },
    ];

    const analyzer = new TriageAnalyzer(runner, sandbox, {
      upstreamRepo,
      timeBudgetMs: 0,
    });
    const report = await analyzer.analyzeBase('main', prs);

    expect(report.partial).toBe(true);
    expect(report.diagnostics.every((d) => d.baseEvaluation.status === 'timeout')).toBe(true);
  });

  it('marks Phase 2 candidate pairs as skipped: time_budget_exceeded when deadline expires after Phase 1', async () => {
    const upstreamRepo = 'carlos/pr-triage';
    fixture.commitFile('shared.txt', 'line 1\nline 2\nline 3\n', 'init');
    const mainSha = fixture.getRevParse('main');

    fixture.createBranch('pr-1', 'main');
    fixture.checkout('pr-1');
    fixture.commitFile('shared.txt', 'pr 1\nline 2\nline 3\n', 'pr 1');
    const pr1Sha = fixture.getRevParse('pr-1');

    fixture.createBranch('pr-2', 'main');
    fixture.checkout('pr-2');
    fixture.commitFile('shared.txt', 'line 1\nline 2\npr 2\n', 'pr 2');
    const pr2Sha = fixture.getRevParse('pr-2');

    fixture.createBranch('pr-3', 'main');
    fixture.checkout('pr-3');
    fixture.commitFile('shared.txt', 'pr 3\nline 2\nline 3\n', 'pr 3');
    const pr3Sha = fixture.getRevParse('pr-3');
    fixture.checkout('main');

    const prs: PullRequestRef[] = [
      {
        number: 1,
        title: 'PR 1',
        author: 'a',
        headRepo: upstreamRepo,
        headRefName: 'pr-1',
        headSha: pr1Sha,
        baseRefName: 'main',
        baseSha: mainSha,
        draft: false,
        updatedAt: '2026-10-14T00:00:00Z',
      },
      {
        number: 2,
        title: 'PR 2',
        author: 'b',
        headRepo: upstreamRepo,
        headRefName: 'pr-2',
        headSha: pr2Sha,
        baseRefName: 'main',
        baseSha: mainSha,
        draft: false,
        updatedAt: '2026-10-14T00:00:00Z',
      },
      {
        number: 3,
        title: 'PR 3',
        author: 'c',
        headRepo: upstreamRepo,
        headRefName: 'pr-3',
        headSha: pr3Sha,
        baseRefName: 'main',
        baseSha: mainSha,
        draft: false,
        updatedAt: '2026-10-14T00:00:00Z',
      },
    ];

    // Advance virtual clock past deadline once Phase 1 finishes (when rev-list runs)
    let fakeNow = 1000;
    const origExec = runner.exec.bind(runner);
    vi.spyOn(runner, 'exec').mockImplementation(async (args, opts) => {
      if (args[0] === 'rev-list') {
        fakeNow = 5000; // Exceeds 1000 + 500 deadline
      }
      return origExec(args, opts);
    });

    const analyzer = new TriageAnalyzer(runner, sandbox, {
      upstreamRepo,
      timeBudgetMs: 500,
      now: () => fakeNow,
    });
    const report = await analyzer.analyzeBase('main', prs);

    expect(report.partial).toBe(true);
    expect(report.diagnostics.every((d) => d.baseEvaluation.status === 'clean')).toBe(true);
    expect(report.pairMatrix.length).toBe(3);
    for (const pair of report.pairMatrix) {
      expect(pair.status).toEqual({
        state: 'skipped',
        reason: 'time_budget_exceeded',
      });
    }
    // Skipped pairs must NOT be grouped together in a merge train
    expect(report.mergeTrains.length).toBe(3);
  });

  it('forwards remaining timeoutMs into runner.commitTree during train grouping and real-chain verification', async () => {
    fixture.commitFile('a.txt', 'a\n', 'init a');
    fixture.commitFile('b.txt', 'b\n', 'init b');
    const mainSha = fixture.getRevParse('main');
    const mainTree = fixture.getTreeOid('main');

    fixture.createBranch('pr-1', 'main');
    fixture.checkout('pr-1');
    fixture.commitFile('a.txt', 'a1\n', 'pr 1');
    const pr1Sha = fixture.getRevParse('pr-1');
    const pr1Tree = fixture.getTreeOid('pr-1');

    fixture.createBranch('pr-2', 'main');
    fixture.checkout('pr-2');
    fixture.commitFile('b.txt', 'b2\n', 'pr 2');
    const pr2Sha = fixture.getRevParse('pr-2');
    const pr2Tree = fixture.getTreeOid('pr-2');
    fixture.checkout('main');

    const commitTreeSpy = vi.spyOn(runner, 'commitTree');
    let fakeNow = 10_000;
    const grouper = new MergeTrainGrouper(runner, sandbox, {
      executionMode: 'commit-tree-fallback-2.40+',
      verifyWithRealCommitChain: true,
      timeoutMs: 5000,
      deadlineMs: 15_000,
      now: () => fakeNow,
    });

    const trains = await grouper.computeMergeTrains({
      baseRefName: 'main',
      baseSha: mainSha,
      baseTreeOid: mainTree,
      prNumbers: [1, 2],
      prTrees: new Map([
        [1, pr1Tree],
        [2, pr2Tree],
      ]),
      prHeadShas: new Map([
        [1, pr1Sha],
        [2, pr2Sha],
      ]),
      pairMatrix: [],
    });

    expect(trains.length).toBe(1);
    expect(trains[0].orderedPrNumbers).toEqual([1, 2]);
    expect(trains[0].verifiedByRealCommitChain).toBe(true);
    expect(commitTreeSpy.mock.calls.length).toBeGreaterThanOrEqual(3);
    for (const call of commitTreeSpy.mock.calls) {
      // 4th argument is timeoutMs forwarded to commitTree
      expect(call[3]).toBe(5000);
    }

    // Expired deadline prevents commitTree calls and returns timeout cleanly
    commitTreeSpy.mockClear();
    fakeNow = 20_000;
    const expiredRes = await grouper.verifyWithRealCommitChain(
      mainSha,
      [1, 2],
      new Map([
        [1, pr1Sha],
        [2, pr2Sha],
      ]),
      5000,
      15_000
    );
    expect(expiredRes.verified).toBe(false);
    expect(expiredRes.evaluation?.status).toBe('timeout');
    expect(commitTreeSpy).not.toHaveBeenCalled();
  });

  it('sets partial: true when time budget expires mid-Phase 3 and tolerates early timeout errors', async () => {
    const upstreamRepo = 'carlos/pr-triage';
    fixture.commitFile('a.txt', 'a\n', 'init a');
    fixture.commitFile('b.txt', 'b\n', 'init b');
    const mainSha = fixture.getRevParse('main');

    fixture.createBranch('pr-1', 'main');
    fixture.checkout('pr-1');
    fixture.commitFile('a.txt', 'a1\n', 'pr 1');
    const pr1Sha = fixture.getRevParse('pr-1');

    fixture.createBranch('pr-2', 'main');
    fixture.checkout('pr-2');
    fixture.commitFile('b.txt', 'b2\n', 'pr 2');
    const pr2Sha = fixture.getRevParse('pr-2');
    fixture.checkout('main');

    const prs: PullRequestRef[] = [
      {
        number: 1,
        title: 'PR 1',
        author: 'a',
        headRepo: upstreamRepo,
        headRefName: 'pr-1',
        headSha: pr1Sha,
        baseRefName: 'main',
        baseSha: mainSha,
        draft: false,
        updatedAt: '2026-10-14T00:00:00Z',
      },
      {
        number: 2,
        title: 'PR 2',
        author: 'b',
        headRepo: upstreamRepo,
        headRefName: 'pr-2',
        headSha: pr2Sha,
        baseRefName: 'main',
        baseSha: mainSha,
        draft: false,
        updatedAt: '2026-10-14T00:00:00Z',
      },
    ];

    // 1. Mid-Phase 3 clock expiry marks report.partial = true even though Phase 1 & 2 finished in time
    let fakeNow = 1000;
    const origCommitTree = runner.commitTree.bind(runner);
    const commitTreeSpy = vi.spyOn(runner, 'commitTree').mockImplementation(async (...args) => {
      // Simulate clock crossing deadline during Phase 3 commit-tree fallback
      fakeNow = 5000;
      return origCommitTree(...args);
    });

    const analyzer = new TriageAnalyzer(runner, sandbox, {
      upstreamRepo,
      executionMode: 'commit-tree-fallback-2.40+',
      timeBudgetMs: 500,
      now: () => fakeNow,
    });
    const report = await analyzer.analyzeBase('main', prs);

    expect(commitTreeSpy).toHaveBeenCalled();
    expect(report.partial).toBe(true);
    expect(report.mergeTrains.length).toBe(2);

    // 2. Early timer firing (timeout error BEFORE fakeNow >= deadlineMs) degrades gracefully instead of throwing
    commitTreeSpy.mockRestore();
    fakeNow = 1000;
    const origExec = runner.exec.bind(runner);
    vi.spyOn(runner, 'exec').mockImplementation(async (args, opts) => {
      if (args[0] === 'rev-list' && args[1] === '--left-right') {
        throw new Error('Git command timed out after 499ms: git rev-list');
      }
      return origExec(args, opts);
    });

    const earlyTimeoutAnalyzer = new TriageAnalyzer(runner, sandbox, {
      upstreamRepo,
      timeBudgetMs: 500,
      now: () => fakeNow,
    });
    const earlyReport = await earlyTimeoutAnalyzer.analyzeBase('main', prs);
    expect(earlyReport.partial).toBe(true);
  });
});
