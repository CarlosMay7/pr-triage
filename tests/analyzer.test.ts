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

    // 2. Stacked: PR 20 is stacked on PR 19
    expect(getDiag(20).stackedOnPR).toBe(19);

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
});
