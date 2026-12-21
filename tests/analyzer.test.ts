import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { GitFixture } from './helpers/git-fixture.js';
import { GitSandbox } from '../src/core/git-sandbox.js';
import { GitRunner } from '../src/core/git-runner.js';
import { TriageAnalyzer } from '../src/core/analyzer.js';
import { PullRequestRef } from '../src/types.js';

describe('TriageAnalyzer & Relationships (Test 6 from RFC v3.0)', () => {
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

  it('correctly diagnoses fork safety, stacked, identical, includes, subsumed, and no-op PRs', async () => {
    const upstreamRepo = 'carlos/pr-triage';

    // 1. Base commit on main
    fixture.commitFile('base.txt', 'base\n', 'initial commit on main');
    const mainSha = fixture.getRevParse('main');

    // PR 10 & 11: Forks with headRefName 'main'
    fixture.createBranch('fork-a-main', 'main');
    fixture.checkout('fork-a-main');
    fixture.commitFile('forkA.txt', 'from fork a\n', 'fork a work');
    const forkASha = fixture.getRevParse('fork-a-main');

    fixture.createBranch('fork-b-main', 'main');
    fixture.checkout('fork-b-main');
    fixture.commitFile('forkB.txt', 'from fork b\n', 'fork b work');
    const forkBSha = fixture.getRevParse('fork-b-main');

    // PR 19 & 20: Stacked PRs (PR 20 based on PR 19's branch)
    fixture.createBranch('feat-alpha', 'main');
    fixture.checkout('feat-alpha');
    fixture.commitFile('alpha.txt', 'part 1\n', 'feat alpha 1');
    const alphaSha = fixture.getRevParse('feat-alpha');

    fixture.createBranch('feat-beta', 'feat-alpha');
    fixture.checkout('feat-beta');
    fixture.commitFile('beta.txt', 'part 2\n', 'feat alpha 2');
    const betaSha = fixture.getRevParse('feat-beta');

    // PR 30 & 31: Identical Trees (duplicate PRs)
    fixture.createBranch('pr-30', 'main');
    fixture.checkout('pr-30');
    fixture.commitFile('dup.txt', 'duplicate fix\n', 'fix in 30');
    const pr30Sha = fixture.getRevParse('pr-30');

    fixture.createBranch('pr-31', 'main');
    fixture.checkout('pr-31');
    fixture.commitFile('dup.txt', 'duplicate fix\n', 'identical fix in 31 by different author');
    const pr31Sha = fixture.getRevParse('pr-31');

    // PR 40 & 41: Includes commits (PR 41 branched from PR 40, both targeting main)
    fixture.createBranch('pr-40', 'main');
    fixture.checkout('pr-40');
    fixture.commitFile('inc-base.txt', 'inc 1\n', 'pr 40 work');
    const pr40Sha = fixture.getRevParse('pr-40');

    fixture.createBranch('pr-41', 'pr-40');
    fixture.checkout('pr-41');
    fixture.commitFile('inc-extra.txt', 'inc 2\n', 'pr 41 extra work');
    const pr41Sha = fixture.getRevParse('pr-41');

    // PR 50 & 51: Subsumption (PR 50 adds one file, PR 51 adds that same file + another)
    fixture.createBranch('pr-50', 'main');
    fixture.checkout('pr-50');
    fixture.commitFile('subsumed.txt', 'common content\n', 'pr 50 work');
    const pr50Sha = fixture.getRevParse('pr-50');

    fixture.createBranch('pr-51', 'main');
    fixture.checkout('pr-51');
    fixture.commitFile('subsumed.txt', 'common content\n', 'same file');
    fixture.commitFile('extra-superset.txt', 'superset\n', 'pr 51 extra');
    const pr51Sha = fixture.getRevParse('pr-51');

    // PR 60: No-Op PR (reverts its own change)
    fixture.createBranch('pr-60', 'main');
    fixture.checkout('pr-60');
    fixture.commitFile('temp.txt', 'temp\n', 'add temp');
    fixture.deleteFile('temp.txt', 'delete temp');
    const pr60Sha = fixture.getRevParse('pr-60');

    fixture.checkout('main');

    const prs: PullRequestRef[] = [
      // Fork safety: PR 11 has baseRefName 'main', but PR 10 is from external fork 'userA/repo'
      {
        number: 10,
        title: 'Fork A',
        author: 'userA',
        headRepo: 'userA/repo',
        headRefName: 'main',
        headSha: forkASha,
        baseRefName: 'main',
        baseSha: mainSha,
        draft: false,
        updatedAt: '2026-10-14T00:00:00Z',
      },
      {
        number: 11,
        title: 'Fork B',
        author: 'userB',
        headRepo: 'userB/repo',
        headRefName: 'main',
        headSha: forkBSha,
        baseRefName: 'main',
        baseSha: mainSha,
        draft: false,
        updatedAt: '2026-10-14T00:00:00Z',
      },
      // Stacked: PR 20 targets 'feat-alpha' which is PR 19 in upstreamRepo
      {
        number: 19,
        title: 'Alpha Part 1',
        author: 'carlos',
        headRepo: upstreamRepo,
        headRefName: 'feat-alpha',
        headSha: alphaSha,
        baseRefName: 'main',
        baseSha: mainSha,
        draft: false,
        updatedAt: '2026-10-14T00:00:00Z',
      },
      {
        number: 20,
        title: 'Alpha Part 2',
        author: 'carlos',
        headRepo: upstreamRepo,
        headRefName: 'feat-beta',
        headSha: betaSha,
        baseRefName: 'feat-alpha',
        baseSha: alphaSha,
        draft: false,
        updatedAt: '2026-10-14T00:00:00Z',
      },
      // Identical trees
      {
        number: 30,
        title: 'Dup 1',
        author: 'author1',
        headRepo: upstreamRepo,
        headRefName: 'pr-30',
        headSha: pr30Sha,
        baseRefName: 'main',
        baseSha: mainSha,
        draft: false,
        updatedAt: '2026-10-14T00:00:00Z',
      },
      {
        number: 31,
        title: 'Dup 2',
        author: 'author2',
        headRepo: upstreamRepo,
        headRefName: 'pr-31',
        headSha: pr31Sha,
        baseRefName: 'main',
        baseSha: mainSha,
        draft: false,
        updatedAt: '2026-10-14T00:00:00Z',
      },
      // Includes commits
      {
        number: 40,
        title: 'Inc Part 1',
        author: 'carlos',
        headRepo: upstreamRepo,
        headRefName: 'pr-40',
        headSha: pr40Sha,
        baseRefName: 'main',
        baseSha: mainSha,
        draft: false,
        updatedAt: '2026-10-14T00:00:00Z',
      },
      {
        number: 41,
        title: 'Inc Part 2',
        author: 'carlos',
        headRepo: upstreamRepo,
        headRefName: 'pr-41',
        headSha: pr41Sha,
        baseRefName: 'main',
        baseSha: mainSha,
        draft: false,
        updatedAt: '2026-10-14T00:00:00Z',
      },
      // Subsumed
      {
        number: 50,
        title: 'Subset PR',
        author: 'authorA',
        headRepo: upstreamRepo,
        headRefName: 'pr-50',
        headSha: pr50Sha,
        baseRefName: 'main',
        baseSha: mainSha,
        draft: false,
        updatedAt: '2026-10-14T00:00:00Z',
      },
      {
        number: 51,
        title: 'Superset PR',
        author: 'authorB',
        headRepo: upstreamRepo,
        headRefName: 'pr-51',
        headSha: pr51Sha,
        baseRefName: 'main',
        baseSha: mainSha,
        draft: false,
        updatedAt: '2026-10-14T00:00:00Z',
      },
      // No-Op
      {
        number: 60,
        title: 'No-Op PR',
        author: 'authorC',
        headRepo: upstreamRepo,
        headRefName: 'pr-60',
        headSha: pr60Sha,
        baseRefName: 'main',
        baseSha: mainSha,
        draft: false,
        updatedAt: '2026-10-14T00:00:00Z',
      },
    ];

    const analyzer = new TriageAnalyzer(runner, sandbox, { upstreamRepo });
    const report = await analyzer.analyzeBase('main', prs);

    const getDiag = (num: number) => report.diagnostics.find((d) => d.prNumber === num)!;

    // 1. Fork safety: PR 11 must NOT be marked as stacked on PR 10!
    expect(getDiag(11).stackedOnPR).toBeUndefined();

    // 2. Stacked: PR 20 is stacked on PR 19 (and must NOT duplicate 19 in includesCommitsOfPRs)
    expect(getDiag(20).stackedOnPR).toBe(19);
    expect(getDiag(20).includesCommitsOfPRs).not.toContain(19);

    // 3. Identical trees: PR 30 and 31 recognize each other
    expect(getDiag(30).identicalTreePRs).toContain(31);
    expect(getDiag(31).identicalTreePRs).toContain(30);

    // 4. Includes commits: PR 41 includes PR 40's commits
    expect(getDiag(41).includesCommitsOfPRs).toContain(40);

    // 5. Subsumption: PR 50 is subsumed by PR 51
    expect(getDiag(50).subsumedByPRs).toContain(51);

    // 6. No-Op: PR 60 is detected as No-Op
    expect(getDiag(60).isNoOp).toBe(true);
  });

  it('uses true merge-base in Phase 1 when main advances after PRs branch off', async () => {
    fixture.commitFile('shared.txt', 'original line\n', 'initial commit on main');
    const oldMainSha = fixture.getRevParse('main');

    // PR 1: disjoint change branched off old main
    fixture.createBranch('pr-clean-old', 'main');
    fixture.checkout('pr-clean-old');
    fixture.commitFile('feature.txt', 'clean feature\n', 'add feature');
    const prCleanSha = fixture.getRevParse('pr-clean-old');

    // PR 2: modifies shared.txt branched off old main
    fixture.createBranch('pr-conflict-old', 'main');
    fixture.checkout('pr-conflict-old');
    fixture.commitFile('shared.txt', 'pr version\n', 'modify shared in pr');
    const prConflictSha = fixture.getRevParse('pr-conflict-old');

    // Advance main: add new file and modify shared.txt (causing conflict with PR 2)
    fixture.checkout('main');
    fixture.commitFile('main-only.txt', 'added on main\n', 'advance main 1');
    fixture.commitFile('shared.txt', 'main version\n', 'advance main 2');

    const prs: PullRequestRef[] = [
      {
        number: 1,
        title: 'Clean old PR',
        author: 'alice',
        headRepo: 'carlos/pr-triage',
        headRefName: 'pr-clean-old',
        headSha: prCleanSha,
        baseRefName: 'main',
        baseSha: oldMainSha,
        draft: false,
        updatedAt: '2026-10-14T00:00:00Z',
      },
      {
        number: 2,
        title: 'Conflicting old PR',
        author: 'bob',
        headRepo: 'carlos/pr-triage',
        headRefName: 'pr-conflict-old',
        headSha: prConflictSha,
        baseRefName: 'main',
        baseSha: oldMainSha,
        draft: false,
        updatedAt: '2026-10-14T00:00:00Z',
      },
    ];

    const analyzer = new TriageAnalyzer(runner, sandbox, {
      upstreamRepo: 'carlos/pr-triage',
      staleThreshold: 1,
    });
    const report = await analyzer.analyzeBase('main', prs);

    const diag1 = report.diagnostics.find((d) => d.prNumber === 1)!;
    expect(diag1.baseEvaluation.status).toBe('clean');
    expect(diag1.commitsBehindBase).toBe(2);
    expect(diag1.commitsAheadOfBase).toBe(1);
    expect(diag1.isStale).toBe(true);
    if (diag1.baseEvaluation.status === 'clean') {
      const ls = await runner.exec(['ls-tree', '--name-only', diag1.baseEvaluation.treeOid]);
      expect(ls.exitCode).toBe(0);
      const files = ls.stdout.trim().split('\n');
      expect(files).toContain('main-only.txt');
      expect(files).toContain('feature.txt');
    }

    const diag2 = report.diagnostics.find((d) => d.prNumber === 2)!;
    expect(diag2.baseEvaluation.status).toBe('conflict');
    expect(diag2.commitsBehindBase).toBe(2);
    expect(diag2.commitsAheadOfBase).toBe(1);
    expect(diag2.isStale).toBe(true);
  });

  it('rejects invalid or flag-like baseRefName and headSha', async () => {
    const analyzer = new TriageAnalyzer(runner, sandbox, { upstreamRepo: 'carlos/pr-triage' });
    await expect(analyzer.analyzeBase('--help', [])).rejects.toThrow();
    await expect(analyzer.analyzeBase('refs/heads/does-not-exist', [])).rejects.toThrow();
  });

  it('detects stale CI using lastCiBaseSha and lastCiCommitSha with fallback to commitsBehindBase', async () => {
    fixture.commitFile('base.txt', 'v0\n', 'c0');
    const base0 = fixture.getRevParse('main');

    fixture.createBranch('pr-fresh-ci', 'main');
    fixture.checkout('pr-fresh-ci');
    fixture.commitFile('fresh.txt', 'fresh\n', 'fresh pr');
    const prFreshSha = fixture.getRevParse('pr-fresh-ci');

    fixture.createBranch('pr-mismatch-ci', 'main');
    fixture.checkout('pr-mismatch-ci');
    fixture.commitFile('mismatch1.txt', 'm1\n', 'ci commit');
    const ciOldHeadSha = fixture.getRevParse('pr-mismatch-ci');
    fixture.commitFile('mismatch2.txt', 'm2\n', 'new commit without ci');
    const prMismatchSha = fixture.getRevParse('pr-mismatch-ci');

    fixture.createBranch('pr-no-ci', 'main');
    fixture.checkout('pr-no-ci');
    fixture.commitFile('noci.txt', 'noci\n', 'no ci');
    const prNoCiSha = fixture.getRevParse('pr-no-ci');

    // Advance main by 3 commits
    fixture.checkout('main');
    fixture.commitFile('m1.txt', '1\n', 'main 1');
    const base1 = fixture.getRevParse('main');
    fixture.commitFile('m2.txt', '2\n', 'main 2');
    fixture.commitFile('m3.txt', '3\n', 'main 3');
    const base3 = fixture.getRevParse('main');

    // PR branched off current tip, but CI ran against base0 (3 commits behind)
    fixture.createBranch('pr-stale-ci-base', 'main');
    fixture.checkout('pr-stale-ci-base');
    fixture.commitFile('stale-ci.txt', 'stale\n', 'stale ci base');
    const prStaleCiBaseSha = fixture.getRevParse('pr-stale-ci-base');
    fixture.checkout('main');

    const basePr = {
      author: 'dev',
      headRepo: 'carlos/pr-triage',
      baseRefName: 'main',
      draft: false,
      updatedAt: '2026-10-14T00:00:00Z',
    };

    const prs: PullRequestRef[] = [
      {
        // Branch is 3 commits behind (> threshold 2), but CI ran against base1 (2 behind <= 2) -> NOT stale
        ...basePr,
        number: 1,
        title: 'Fresh CI',
        headRefName: 'pr-fresh-ci',
        headSha: prFreshSha,
        baseSha: base0,
        lastCiCommitSha: prFreshSha,
        lastCiBaseSha: base1,
      },
      {
        // Branch is 0 commits behind, but CI ran against base0 (3 behind > 2) -> STALE
        ...basePr,
        number: 2,
        title: 'Stale CI base',
        headRefName: 'pr-stale-ci-base',
        headSha: prStaleCiBaseSha,
        baseSha: base3,
        lastCiCommitSha: prStaleCiBaseSha,
        lastCiBaseSha: base0,
      },
      {
        // CI ran against current base3, but on an older head commit -> STALE
        ...basePr,
        number: 3,
        title: 'Mismatched CI commit',
        headRefName: 'pr-mismatch-ci',
        headSha: prMismatchSha,
        baseSha: base0,
        lastCiCommitSha: ciOldHeadSha,
        lastCiBaseSha: base3,
      },
      {
        // No CI metadata -> falls back to commitsBehindBase (3 > 2) -> STALE
        ...basePr,
        number: 4,
        title: 'No CI metadata',
        headRefName: 'pr-no-ci',
        headSha: prNoCiSha,
        baseSha: base0,
      },
    ];

    const analyzer = new TriageAnalyzer(runner, sandbox, {
      upstreamRepo: 'carlos/pr-triage',
      staleThreshold: 2,
    });
    const report = await analyzer.analyzeBase('main', prs);
    const getDiag = (num: number) => report.diagnostics.find((d) => d.prNumber === num)!;

    expect(getDiag(1).commitsBehindBase).toBe(3);
    expect(getDiag(1).isStale).toBe(false);

    expect(getDiag(2).commitsBehindBase).toBe(0);
    expect(getDiag(2).isStale).toBe(true);

    expect(getDiag(3).isStale).toBe(true);

    expect(getDiag(4).commitsBehindBase).toBe(3);
    expect(getDiag(4).isStale).toBe(true);
  });

  it('produces identical diagnostics in commit-tree-fallback-2.40+ mode without polluting repo', async () => {
    fixture.commitFile('shared.txt', 'line 1\nline 2\n', 'init');
    const mainSha = fixture.getRevParse('main');

    fixture.createBranch('pr-a', 'main');
    fixture.checkout('pr-a');
    fixture.commitFile('shared.txt', 'line 1 changed by A\nline 2\n', 'pr a');
    const prASha = fixture.getRevParse('pr-a');

    fixture.createBranch('pr-b', 'main');
    fixture.checkout('pr-b');
    fixture.commitFile('shared.txt', 'line 1 changed by B\nline 2\n', 'pr b');
    const prBSha = fixture.getRevParse('pr-b');

    fixture.checkout('main');

    const initialConfig = fixture.readConfigFile();
    const initialObjects = fixture.countLooseObjects();

    const prs: PullRequestRef[] = [
      {
        number: 1,
        title: 'PR A',
        author: 'a',
        headRepo: 'carlos/pr-triage',
        headRefName: 'pr-a',
        headSha: prASha,
        baseRefName: 'main',
        baseSha: mainSha,
        draft: false,
        updatedAt: '2026-10-14T00:00:00Z',
      },
      {
        number: 2,
        title: 'PR B',
        author: 'b',
        headRepo: 'carlos/pr-triage',
        headRefName: 'pr-b',
        headSha: prBSha,
        baseRefName: 'main',
        baseSha: mainSha,
        draft: false,
        updatedAt: '2026-10-14T00:00:00Z',
      },
    ];

    const fallbackAnalyzer = new TriageAnalyzer(runner, sandbox, {
      upstreamRepo: 'carlos/pr-triage',
      executionMode: 'commit-tree-fallback-2.40+',
      verifyWithRealCommitChain: true,
    });
    const fallbackReport = await fallbackAnalyzer.analyzeBase('main', prs);

    const pair = fallbackReport.pairMatrix.find((p) => p.prA === 1 && p.prB === 2)!;
    expect(pair.status.state).toBe('evaluated');
    if (pair.status.state === 'evaluated') {
      expect(pair.status.evaluation.status).toBe('conflict');
      if (pair.status.evaluation.status === 'conflict') {
        expect(pair.status.evaluation.conflicts.some((c) => c.category === 'content')).toBe(true);
      }
    }

    expect(fallbackReport.mergeTrains.length).toBe(2);
    expect(fallbackReport.mergeTrains.every((t) => t.verifiedByRealCommitChain === true)).toBe(true);
    expect(fixture.readConfigFile()).toBe(initialConfig);
    expect(fixture.countLooseObjects()).toBe(initialObjects);
  });
});
