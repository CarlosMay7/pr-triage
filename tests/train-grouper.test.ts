import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { GitFixture } from './helpers/git-fixture.js';
import { GitSandbox } from '../src/core/git-sandbox.js';
import { GitRunner } from '../src/core/git-runner.js';
import { TriageAnalyzer } from '../src/core/analyzer.js';
import { MergeTrainGrouper } from '../src/core/train-grouper.js';
import { PullRequestRef } from '../src/types.js';

describe('Merge Trains & Non-Transitivity (Test 5 from RFC v3.0)', () => {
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

  it('detects cooperative directory rename non-transitivity and expels conflicting PR from train', async () => {
    const upstreamRepo = 'carlos/pr-triage';

    // 1. Base on main: src/foo has x.ts and y.ts
    fixture.commitFile('src/foo/x.ts', 'x content\n', 'init x');
    fixture.commitFile('src/foo/y.ts', 'y content\n', 'init y');
    const mainSha = fixture.getRevParse('main');

    // PR A (101): moves x.ts to src/bar/x.ts
    fixture.createBranch('pr-a', 'main');
    fixture.checkout('pr-a');
    fixture.renameFile('src/foo/x.ts', 'src/bar/x.ts', 'move x to bar');
    const prASha = fixture.getRevParse('pr-a');

    // PR B (102): moves y.ts to src/bar/y.ts
    fixture.createBranch('pr-b', 'main');
    fixture.checkout('pr-b');
    fixture.renameFile('src/foo/y.ts', 'src/bar/y.ts', 'move y to bar');
    const prBSha = fixture.getRevParse('pr-b');

    // PR C (103): creates new file src/foo/new.ts
    fixture.createBranch('pr-c', 'main');
    fixture.checkout('pr-c');
    fixture.commitFile('src/foo/new.ts', 'new file in foo\n', 'add new file');
    const prCSha = fixture.getRevParse('pr-c');

    fixture.checkout('main');

    const prs: PullRequestRef[] = [
      {
        number: 101,
        title: 'PR A - move x',
        author: 'devA',
        headRepo: upstreamRepo,
        headRefName: 'pr-a',
        headSha: prASha,
        baseRefName: 'main',
        baseSha: mainSha,
        draft: false,
        updatedAt: '2026-10-14T01:00:00Z',
      },
      {
        number: 102,
        title: 'PR B - move y',
        author: 'devB',
        headRepo: upstreamRepo,
        headRefName: 'pr-b',
        headSha: prBSha,
        baseRefName: 'main',
        baseSha: mainSha,
        draft: false,
        updatedAt: '2026-10-14T02:00:00Z',
      },
      {
        number: 103,
        title: 'PR C - new in foo',
        author: 'devC',
        headRepo: upstreamRepo,
        headRefName: 'pr-c',
        headSha: prCSha,
        baseRefName: 'main',
        baseSha: mainSha,
        draft: false,
        updatedAt: '2026-10-14T03:00:00Z',
      },
    ];

    const analyzer = new TriageAnalyzer(runner, sandbox, { upstreamRepo });
    const report = await analyzer.analyzeBase('main', prs);

    // 1. Verify pairwise results: all pairs are pairwise compatible (pruned or clean)
    // A and B
    const pairAB = report.pairMatrix.find(
      (p) => (p.prA === 101 && p.prB === 102) || (p.prA === 102 && p.prB === 101)
    );
    expect(pairAB).toBeDefined();
    expect(['pruned', 'evaluated']).toContain(pairAB?.status.state);
    if (pairAB?.status.state === 'evaluated') {
      expect(pairAB.status.evaluation.status).toBe('clean');
    }

    // A and C
    const pairAC = report.pairMatrix.find(
      (p) => (p.prA === 101 && p.prB === 103) || (p.prA === 103 && p.prB === 101)
    );
    expect(pairAC).toBeDefined();
    expect(['pruned', 'evaluated']).toContain(pairAC?.status.state);
    if (pairAC?.status.state === 'evaluated') {
      expect(pairAC.status.evaluation.status).toBe('clean');
    }

    // B and C
    const pairBC = report.pairMatrix.find(
      (p) => (p.prA === 102 && p.prB === 103) || (p.prA === 103 && p.prB === 102)
    );
    expect(pairBC).toBeDefined();
    expect(['pruned', 'evaluated']).toContain(pairBC?.status.state);
    if (pairBC?.status.state === 'evaluated') {
      expect(pairBC.status.evaluation.status).toBe('clean');
    }

    // 2. Cumulative merge train verification:
    // Train with 101 and 102 is formed together!
    // But PR 103 must be separated from [101, 102] because (101+102)+103 triggers cooperative directory rename conflict!
    const trainWithAandB = report.mergeTrains.find(
      (t) => t.orderedPrNumbers.includes(101) && t.orderedPrNumbers.includes(102)
    );
    expect(trainWithAandB).toBeDefined();
    expect(trainWithAandB?.orderedPrNumbers).not.toContain(103);
    expect(trainWithAandB?.verifiedByRealCommitChain).toBe(false);

    // PR 103 must be in its own train
    const trainWithC = report.mergeTrains.find((t) => t.orderedPrNumbers.includes(103));
    expect(trainWithC).toBeDefined();
    expect(trainWithC?.orderedPrNumbers).toEqual([103]);
    expect(trainWithC?.verifiedByRealCommitChain).toBe(false);
  });

  it('separates timeout and skipped (mega_pr) pairs into distinct trains', async () => {
    fixture.commitFile('base.txt', 'base\n', 'init');
    const mainSha = fixture.getRevParse('main');
    const mainTree = fixture.getTreeOid('main');

    const grouper = new MergeTrainGrouper(runner, sandbox);
    const trains = await grouper.computeMergeTrains({
      baseRefName: 'main',
      baseSha: mainSha,
      baseTreeOid: mainTree,
      prNumbers: [1, 2, 3],
      prTrees: new Map([
        [1, mainTree],
        [2, mainTree],
        [3, mainTree],
      ]),
      pairMatrix: [
        { prA: 1, prB: 2, status: { state: 'evaluated', evaluation: { status: 'timeout', timeoutMs: 100 } } },
        { prA: 1, prB: 3, status: { state: 'skipped', reason: 'mega_pr' } },
        { prA: 2, prB: 3, status: { state: 'skipped', reason: 'mega_pr' } },
      ],
    });

    expect(trains.map((t) => t.orderedPrNumbers)).toEqual([[1], [2], [3]]);
    expect(trains.every((t) => t.verifiedByRealCommitChain === false)).toBe(true);
  });

  it('throws an explicit error when a PR tree OID is missing', async () => {
    const grouper = new MergeTrainGrouper(runner, sandbox);
    await expect(
      grouper.computeMergeTrains({
        baseRefName: 'main',
        baseSha: 'abc',
        baseTreeOid: 'def',
        prNumbers: [1, 2],
        prTrees: new Map([[1, 'tree1']]),
        pairMatrix: [],
      })
    ).rejects.toThrow(/#2/);
  });

  it('detects cooperative non-transitivity in commit-tree-fallback-2.40+ mode and verifies with real commit chain', async () => {
    const upstreamRepo = 'carlos/pr-triage';

    fixture.commitFile('src/foo/x.ts', 'x content\n', 'init x');
    fixture.commitFile('src/foo/y.ts', 'y content\n', 'init y');
    const mainSha = fixture.getRevParse('main');

    fixture.createBranch('pr-a', 'main');
    fixture.checkout('pr-a');
    fixture.renameFile('src/foo/x.ts', 'src/bar/x.ts', 'move x to bar');
    const prASha = fixture.getRevParse('pr-a');

    fixture.createBranch('pr-b', 'main');
    fixture.checkout('pr-b');
    fixture.renameFile('src/foo/y.ts', 'src/bar/y.ts', 'move y to bar');
    const prBSha = fixture.getRevParse('pr-b');

    fixture.createBranch('pr-c', 'main');
    fixture.checkout('pr-c');
    fixture.commitFile('src/foo/new.ts', 'new file in foo\n', 'add new file');
    const prCSha = fixture.getRevParse('pr-c');

    fixture.checkout('main');

    const prs: PullRequestRef[] = [
      {
        number: 101,
        title: 'PR A',
        author: 'devA',
        headRepo: upstreamRepo,
        headRefName: 'pr-a',
        headSha: prASha,
        baseRefName: 'main',
        baseSha: mainSha,
        draft: false,
        updatedAt: '2026-10-14T01:00:00Z',
      },
      {
        number: 102,
        title: 'PR B',
        author: 'devB',
        headRepo: upstreamRepo,
        headRefName: 'pr-b',
        headSha: prBSha,
        baseRefName: 'main',
        baseSha: mainSha,
        draft: false,
        updatedAt: '2026-10-14T02:00:00Z',
      },
      {
        number: 103,
        title: 'PR C',
        author: 'devC',
        headRepo: upstreamRepo,
        headRefName: 'pr-c',
        headSha: prCSha,
        baseRefName: 'main',
        baseSha: mainSha,
        draft: false,
        updatedAt: '2026-10-14T03:00:00Z',
      },
    ];

    const analyzer = new TriageAnalyzer(runner, sandbox, {
      upstreamRepo,
      executionMode: 'commit-tree-fallback-2.40+',
      verifyWithRealCommitChain: true,
    });
    const report = await analyzer.analyzeBase('main', prs);

    const trainAB = report.mergeTrains.find(
      (t) => t.orderedPrNumbers.includes(101) && t.orderedPrNumbers.includes(102)
    );
    expect(trainAB).toBeDefined();
    expect(trainAB?.orderedPrNumbers).not.toContain(103);
    expect(trainAB?.verifiedByRealCommitChain).toBe(true);

    const trainC = report.mergeTrains.find((t) => t.orderedPrNumbers.includes(103));
    expect(trainC?.orderedPrNumbers).toEqual([103]);
    expect(trainC?.verifiedByRealCommitChain).toBe(true);

    // Direct real commit-chain check on [101, 102, 103] must fail at PR 103
    const grouper = new MergeTrainGrouper(runner, sandbox, { verifyWithRealCommitChain: true });
    const headShas = new Map([
      [101, prASha],
      [102, prBSha],
      [103, prCSha],
    ]);
    const badCheck = await grouper.verifyWithRealCommitChain(mainSha, [101, 102, 103], headShas);
    expect(badCheck.verified).toBe(false);
    expect(badCheck.failedAtPr).toBe(103);
    expect(badCheck.evaluation?.status).toBe('conflict');

    // Without head SHA for PR 102, verification must stay truthfully false
    const incompleteTrains = await grouper.computeMergeTrains({
      baseRefName: 'main',
      baseSha: mainSha,
      baseTreeOid: report.baseTreeOid,
      prNumbers: [101, 102],
      prTrees: new Map([
        [101, report.diagnostics.find((d) => d.prNumber === 101)!.baseEvaluation.status === 'clean'
          ? (report.diagnostics.find((d) => d.prNumber === 101)!.baseEvaluation as { status: 'clean'; treeOid: string }).treeOid
          : ''],
        [102, report.diagnostics.find((d) => d.prNumber === 102)!.baseEvaluation.status === 'clean'
          ? (report.diagnostics.find((d) => d.prNumber === 102)!.baseEvaluation as { status: 'clean'; treeOid: string }).treeOid
          : ''],
      ]),
      prHeadShas: new Map([[101, prASha]]),
      pairMatrix: [],
    });
    expect(incompleteTrains.length).toBe(1);
    expect(incompleteTrains[0].verifiedByRealCommitChain).toBe(false);
  });
});
