import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { GitFixture } from './helpers/git-fixture.js';
import { GitSandbox } from '../src/core/git-sandbox.js';
import { GitExecutionMode, GitRunner } from '../src/core/git-runner.js';
import { BatchMergeCoordinator } from '../src/core/batch-merge.js';
import { MergeEvaluation } from '../src/types.js';

describe('Differential Projection vs Real Sequential Commit Merge (Test 8 from RFC v3.0)', () => {
  let fixture: GitFixture;
  let sandbox: GitSandbox;
  let runner: GitRunner;
  let coordinator: BatchMergeCoordinator;
  let supportedModes: GitExecutionMode[] = ['commit-tree-fallback-2.40+'];

  beforeEach(async () => {
    fixture = new GitFixture();
    sandbox = new GitSandbox({ repoDir: fixture.dir });
    runner = new GitRunner(fixture.dir, sandbox);
    coordinator = new BatchMergeCoordinator({ cwd: fixture.dir, sandbox });
    const version = await runner.getVersion();
    supportedModes =
      version.mode === 'native-trees-2.45+'
        ? ['native-trees-2.45+', 'commit-tree-fallback-2.40+']
        : ['commit-tree-fallback-2.40+'];
  });

  afterEach(() => {
    sandbox.dispose();
    fixture.dispose();
  });

  async function runSingleMerge(
    branchA: string,
    branchB: string,
    base?: string
  ): Promise<MergeEvaluation> {
    const map = await coordinator.evaluateBatch([{ id: 'm', base, branchA, branchB }]);
    return map.get('m')!;
  }

  /**
   * Compares projected merge (both native-trees when supported and commit-tree-fallback)
   * against the real sequential commit merge:
   *   1. T_A = merge(baseSha, prASha)
   *   2. C_A = commit-tree T_A -p baseSha -p prASha
   *   3. real = merge(C_A, prBSha)   (no forced --merge-base)
   */
  async function assertProjectionMatchesReal(baseSha: string, prASha: string, prBSha: string) {
    const baseTree = fixture.getTreeOid(baseSha);

    const evalA = await runSingleMerge(baseSha, prASha);
    const evalB = await runSingleMerge(baseSha, prBSha);
    expect(evalA.status).toBe('clean');
    expect(evalB.status).toBe('clean');
    if (evalA.status !== 'clean' || evalB.status !== 'clean') return;

    // Real sequential commit merge
    const mergeCommitA = await runner.commitTree(evalA.treeOid, [baseSha, prASha], 'merge PR A');
    const realEval = await runSingleMerge(mergeCommitA, prBSha);

    for (const mode of supportedModes) {
      let projectedEval: MergeEvaluation;
      if (mode === 'native-trees-2.45+') {
        projectedEval = await runSingleMerge(evalA.treeOid, evalB.treeOid, baseTree);
      } else {
        const synA = await runner.commitTree(evalA.treeOid, [baseSha], 'triage-proj');
        const synB = await runner.commitTree(evalB.treeOid, [baseSha], 'triage-proj');
        projectedEval = await runSingleMerge(synA, synB, baseSha);
      }

      expect(projectedEval.status).toBe(realEval.status);

      if (projectedEval.status === 'clean' && realEval.status === 'clean') {
        expect(projectedEval.treeOid).toBe(realEval.treeOid);
      } else if (projectedEval.status === 'conflict' && realEval.status === 'conflict') {
        const projectedCategories = new Set(projectedEval.conflicts.map((c) => c.category));
        const realCategories = new Set(realEval.conflicts.map((c) => c.category));
        expect(projectedCategories).toEqual(realCategories);
      }
    }

    return realEval;
  }

  it('matches on clean disjoint merges', async () => {
    fixture.commitFile('base.txt', 'base\n', 'init');
    const baseSha = fixture.getRevParse('main');

    fixture.createBranch('pr-a', 'main');
    fixture.checkout('pr-a');
    fixture.commitFile('src/a.ts', 'export const a = 1;\n', 'pr a');
    const prASha = fixture.getRevParse('pr-a');

    fixture.createBranch('pr-b', 'main');
    fixture.checkout('pr-b');
    fixture.commitFile('src/b.ts', 'export const b = 2;\n', 'pr b');
    const prBSha = fixture.getRevParse('pr-b');

    fixture.checkout('main');

    const real = await assertProjectionMatchesReal(baseSha, prASha, prBSha);
    expect(real?.status).toBe('clean');
  });

  it('matches on clean same-file non-conflicting merges', async () => {
    const content = Array.from({ length: 25 }, (_, i) => `line ${i + 1}`).join('\n') + '\n';
    fixture.commitFile('app.ts', content, 'init');
    const baseSha = fixture.getRevParse('main');

    fixture.createBranch('pr-a', 'main');
    fixture.checkout('pr-a');
    fixture.commitFile('app.ts', content.replace('line 2', 'line 2 from A'), 'pr a');
    const prASha = fixture.getRevParse('pr-a');

    fixture.createBranch('pr-b', 'main');
    fixture.checkout('pr-b');
    fixture.commitFile('app.ts', content.replace('line 24', 'line 24 from B'), 'pr b');
    const prBSha = fixture.getRevParse('pr-b');

    fixture.checkout('main');

    const real = await assertProjectionMatchesReal(baseSha, prASha, prBSha);
    expect(real?.status).toBe('clean');
  });

  it('matches on content conflicts', async () => {
    fixture.commitFile('shared.ts', 'export const x = 1;\n', 'init');
    const baseSha = fixture.getRevParse('main');

    fixture.createBranch('pr-a', 'main');
    fixture.checkout('pr-a');
    fixture.commitFile('shared.ts', 'export const x = 10;\n', 'pr a');
    const prASha = fixture.getRevParse('pr-a');

    fixture.createBranch('pr-b', 'main');
    fixture.checkout('pr-b');
    fixture.commitFile('shared.ts', 'export const x = 20;\n', 'pr b');
    const prBSha = fixture.getRevParse('pr-b');

    fixture.checkout('main');

    const real = await assertProjectionMatchesReal(baseSha, prASha, prBSha);
    expect(real?.status).toBe('conflict');
    if (real?.status === 'conflict') {
      expect(real.conflicts.some((c) => c.category === 'content')).toBe(true);
    }
  });

  it('matches on asymmetric rename (conflicting and non-conflicting)', async () => {
    const content = Array.from({ length: 20 }, (_, i) => `export const l${i + 1} = ${i + 1};`).join('\n') + '\n';
    fixture.commitFile('old.ts', content, 'init');

    // PR_A edits old.ts off older main
    fixture.createBranch('pr-a', 'main');
    fixture.checkout('pr-a');
    fixture.commitFile('old.ts', content.replace('l2 = 2;', 'l2 = 200;'), 'pr a');
    const prASha = fixture.getRevParse('pr-a');

    // main renames old.ts -> new.ts
    fixture.checkout('main');
    fixture.renameFile('old.ts', 'new.ts', 'rename old -> new');
    const baseSha = fixture.getRevParse('main');

    // PR_B conflicts on line 2 of new.ts
    fixture.createBranch('pr-b-conflict', 'main');
    fixture.checkout('pr-b-conflict');
    fixture.commitFile('new.ts', content.replace('l2 = 2;', 'l2 = 999;'), 'pr b conflict');
    const prBConflictSha = fixture.getRevParse('pr-b-conflict');

    // PR_B clean edits line 19 of new.ts
    fixture.createBranch('pr-b-clean', 'main');
    fixture.checkout('pr-b-clean');
    fixture.commitFile('new.ts', content.replace('l19 = 19;', 'l19 = 1900;'), 'pr b clean');
    const prBCleanSha = fixture.getRevParse('pr-b-clean');

    fixture.checkout('main');

    const conflictReal = await assertProjectionMatchesReal(baseSha, prASha, prBConflictSha);
    expect(conflictReal?.status).toBe('conflict');

    const cleanReal = await assertProjectionMatchesReal(baseSha, prASha, prBCleanSha);
    expect(cleanReal?.status).toBe('clean');
  });

  it('matches on directory rename (CONFLICT file location)', async () => {
    fixture.commitFile('src/foo/a.ts', 'a\n', 'init a');
    fixture.commitFile('src/foo/b.ts', 'b\n', 'init b');
    const baseSha = fixture.getRevParse('main');

    fixture.createBranch('pr-a', 'main');
    fixture.checkout('pr-a');
    fixture.git(['mv', 'src/foo', 'src/bar']);
    fixture.git(['commit', '-m', 'rename dir src/foo to src/bar']);
    const prASha = fixture.getRevParse('pr-a');

    fixture.createBranch('pr-b', 'main');
    fixture.checkout('pr-b');
    fixture.commitFile('src/foo/new.ts', 'new\n', 'add file in old dir');
    const prBSha = fixture.getRevParse('pr-b');

    fixture.checkout('main');

    const real = await assertProjectionMatchesReal(baseSha, prASha, prBSha);
    expect(real?.status).toBe('conflict');
    if (real?.status === 'conflict') {
      expect(real.conflicts.some((c) => c.category === 'file_location')).toBe(true);
    }
  });
});
