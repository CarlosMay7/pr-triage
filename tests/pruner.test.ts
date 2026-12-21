import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { GitFixture } from './helpers/git-fixture.js';
import { GitSandbox } from '../src/core/git-sandbox.js';
import { GitRunner } from '../src/core/git-runner.js';
import { PathPruner } from '../src/core/pruner.js';
import { BatchMergeCoordinator } from '../src/core/batch-merge.js';

describe('PathPruner v3 with vanishedDirs (Test 3 from RFC v3.0)', () => {
  let fixture: GitFixture;
  let sandbox: GitSandbox;
  let runner: GitRunner;
  let pruner: PathPruner;

  beforeEach(() => {
    fixture = new GitFixture();
    sandbox = new GitSandbox({ repoDir: fixture.dir });
    runner = new GitRunner(fixture.dir, sandbox);
    pruner = new PathPruner(runner);
  });

  afterEach(() => {
    sandbox.dispose();
    fixture.dispose();
  });

  it('prunes completely disjoint PRs that touch different files and directories', async () => {
    fixture.commitFile('src/a/file1.ts', 'a\n', 'init a');
    fixture.commitFile('src/b/file2.ts', 'b\n', 'init b');
    const baseTreeOid = fixture.getTreeOid('main');

    // PR 1: edits src/a/file1.ts
    fixture.createBranch('pr-1', 'main');
    fixture.checkout('pr-1');
    fixture.commitFile('src/a/file1.ts', 'a modified\n', 'mod a');
    const pr1TreeOid = fixture.getTreeOid('pr-1');

    // PR 2: edits src/b/file2.ts
    fixture.createBranch('pr-2', 'main');
    fixture.checkout('pr-2');
    fixture.commitFile('src/b/file2.ts', 'b modified\n', 'mod b');
    const pr2TreeOid = fixture.getTreeOid('pr-2');

    const profile1 = await pruner.buildProfile(1, baseTreeOid, pr1TreeOid);
    const profile2 = await pruner.buildProfile(2, baseTreeOid, pr2TreeOid);

    const result = pruner.evaluatePair(profile1, profile2);
    expect(result.shouldEvaluate).toBe(false);
    expect(result.reason).toBe('pruned');
  });

  it('catches directory rename vs new file via vanishedDirs and captures CONFLICT (file location) in merge (Test 3)', async () => {
    // 1. Initial state on main: src/foo has two files
    fixture.commitFile('src/foo/old1.ts', 'console.log("old1");\n', 'init old1');
    fixture.commitFile('src/foo/old2.ts', 'console.log("old2");\n', 'init old2');
    const baseSha = fixture.getRevParse('main');
    const baseTreeOid = fixture.getTreeOid('main');

    // 2. PR A: moves src/foo/ to src/bar/ (emptying src/foo completely)
    fixture.createBranch('pr-a', 'main');
    fixture.checkout('pr-a');
    fixture.renameFile('src/foo/old1.ts', 'src/bar/old1.ts', 'move old1 to bar');
    fixture.renameFile('src/foo/old2.ts', 'src/bar/old2.ts', 'move old2 to bar');
    const prATreeOid = fixture.getTreeOid('pr-a');
    const prASha = fixture.getRevParse('pr-a');

    // 3. PR B: adds new file in src/foo/new.ts
    fixture.createBranch('pr-b', 'main');
    fixture.checkout('pr-b');
    fixture.commitFile('src/foo/new.ts', 'console.log("new file in foo");\n', 'add new.ts');
    const prBTreeOid = fixture.getTreeOid('pr-b');
    const prBSha = fixture.getRevParse('pr-b');

    // 4. Build profiles
    const profileA = await pruner.buildProfile(1, baseTreeOid, prATreeOid);
    const profileB = await pruner.buildProfile(2, baseTreeOid, prBTreeOid);

    // Profile A must have 'src/foo' in vanishedDirs!
    expect(profileA.vanishedDirs).toContain('src/foo');
    // Profile B must have 'src/foo' in parentDirs!
    expect(profileB.parentDirs).toContain('src/foo');

    // Neither share any modifiedFiles!
    const sharedFiles = profileA.modifiedFiles.filter((f) => profileB.modifiedFiles.includes(f));
    expect(sharedFiles.length).toBe(0);

    // But Pruner v3 must prevent pruning through vanishedDirs collision!
    const pruneResult = pruner.evaluatePair(profileA, profileB);
    expect(pruneResult.shouldEvaluate).toBe(true);
    expect(pruneResult.reason).toBe('candidate');
    expect(pruneResult.collisionTypes).toContain('vanished_dir_collision');

    // 5. Evaluate the candidate with merge-tree to confirm CONFLICT (file location)
    const coordinator = new BatchMergeCoordinator({ cwd: fixture.dir, sandbox });
    const results = await coordinator.evaluateBatch([
      { id: 'pair-a-b', base: baseSha, branchA: prASha, branchB: prBSha },
    ]);

    const evalResult = results.get('pair-a-b');
    expect(evalResult).toBeDefined();
    expect(evalResult?.status).toBe('conflict');

    if (evalResult?.status === 'conflict') {
      const fileLocConflict = evalResult.conflicts.find((c) => c.category === 'file_location');
      expect(fileLocConflict).toBeDefined();
      expect(fileLocConflict?.rawType).toContain('CONFLICT');
      expect(fileLocConflict?.message).toContain('CONFLICT (file location)');
    }
  });

  it('skips evaluation for mega-PRs exceeding maxFilesPerPR', async () => {
    const customPruner = new PathPruner(runner, { maxFilesPerPR: 2 });
    const profileA = {
      prNumber: 1,
      modifiedFiles: ['f1.ts', 'f2.ts', 'f3.ts'],
      parentDirs: [],
      vanishedDirs: [],
    };
    const profileB = {
      prNumber: 2,
      modifiedFiles: ['f1.ts'],
      parentDirs: [],
      vanishedDirs: [],
    };

    const result = customPruner.evaluatePair(profileA, profileB);
    expect(result.shouldEvaluate).toBe(false);
    expect(result.reason).toBe('mega_pr');
  });

  it('does not mark a directory as vanished on partial move', async () => {
    fixture.commitFile('src/foo/old1.ts', '1\n', 'init old1');
    fixture.commitFile('src/foo/old2.ts', '2\n', 'init old2');
    const baseTreeOid = fixture.getTreeOid('main');

    fixture.createBranch('pr-partial', 'main');
    fixture.checkout('pr-partial');
    fixture.renameFile('src/foo/old1.ts', 'src/bar/old1.ts', 'move only old1');
    const prTreeOid = fixture.getTreeOid('pr-partial');

    const profile = await pruner.buildProfile(1, baseTreeOid, prTreeOid);
    expect(profile.vanishedDirs).not.toContain('src/foo');
  });

  it('detects file_dir_collision when one PR replaces a path with a directory', () => {
    const profileA = {
      prNumber: 1,
      modifiedFiles: ['src/foo'],
      parentDirs: ['src'],
      vanishedDirs: [],
    };
    const profileB = {
      prNumber: 2,
      modifiedFiles: ['src/foo/bar.ts'],
      parentDirs: ['src', 'src/foo'],
      vanishedDirs: [],
    };

    const result = pruner.evaluatePair(profileA, profileB);
    expect(result.shouldEvaluate).toBe(true);
    expect(result.reason).toBe('candidate');
    expect(result.collisionTypes).toContain('file_dir_collision');
  });

  it('ignores hot files by exact path and glob pattern (including parentDirs filtering)', () => {
    const hotPruner = new PathPruner(runner, {
      ignoreHotFiles: ['*.lock', 'pnpm-lock.yaml', 'src/gen/*.ts'],
    });
    const profileA = {
      prNumber: 1,
      modifiedFiles: ['Cargo.lock', 'packages/a/pnpm-lock.yaml', 'src/gen/api.ts'],
      parentDirs: ['packages', 'packages/a', 'src', 'src/gen'],
      vanishedDirs: [],
    };
    const profileB = {
      prNumber: 2,
      modifiedFiles: ['Cargo.lock', 'packages/a/pnpm-lock.yaml', 'src/gen/api.ts'],
      parentDirs: ['packages', 'packages/a', 'src', 'src/gen'],
      vanishedDirs: ['src/gen'],
    };

    const pruned = hotPruner.evaluatePair(profileA, profileB);
    expect(pruned.shouldEvaluate).toBe(false);
    expect(pruned.reason).toBe('pruned');

    // Non-ignored file still triggers candidate evaluation
    const profileC = {
      prNumber: 3,
      modifiedFiles: ['src/app.ts', 'Cargo.lock'],
      parentDirs: ['src'],
      vanishedDirs: [],
    };
    const profileD = {
      prNumber: 4,
      modifiedFiles: ['src/app.ts', 'Cargo.lock'],
      parentDirs: ['src'],
      vanishedDirs: [],
    };
    const candidate = hotPruner.evaluatePair(profileC, profileD);
    expect(candidate.shouldEvaluate).toBe(true);
    expect(candidate.collisionTypes).toEqual(['file_overlap']);
  });

  it('throws and does not poison cache when ls-tree or diff-tree exits non-zero', async () => {
    let calls = 0;
    const mockRunner = {
      exec: async (args: string[]) => {
        calls++;
        if (args[0] === 'ls-tree' && calls === 1) {
          return { stdout: '', stderr: 'fatal: not a tree object', exitCode: 128 };
        }
        if (args[0] === 'ls-tree') {
          return { stdout: 'src/a/file.ts\0', stderr: '', exitCode: 0 };
        }
        return { stdout: '', stderr: 'fatal: bad object', exitCode: 128 };
      },
    } as unknown as GitRunner;

    const mockPruner = new PathPruner(mockRunner);
    await expect(mockPruner.getBaseDirCounts('bad-oid')).rejects.toThrow(/ls-tree/);
    // Second call must retry (not return cached empty map)
    const counts = await mockPruner.getBaseDirCounts('bad-oid');
    expect(counts.get('src/a')).toBe(1);

    await expect(mockPruner.buildProfile(1, 'bad-oid', 'bad-pr')).rejects.toThrow(/diff-tree/);
  });

  it('parses defensive R/C status tokens from diff-tree output', async () => {
    const mockRunner = {
      exec: async (args: string[]) => {
        if (args[0] === 'ls-tree') {
          return { stdout: 'src/old/a.ts\0src/kept/b.ts\0', stderr: '', exitCode: 0 };
        }
        return {
          stdout: 'R100\0src/old/a.ts\0src/new/a.ts\0C100\0src/kept/b.ts\0src/copy/b.ts\0',
          stderr: '',
          exitCode: 0,
        };
      },
    } as unknown as GitRunner;

    const mockPruner = new PathPruner(mockRunner);
    const profile = await mockPruner.buildProfile(1, 'base', 'pr');
    expect(profile.modifiedFiles).toEqual([
      'src/copy/b.ts',
      'src/kept/b.ts',
      'src/new/a.ts',
      'src/old/a.ts',
    ]);
    expect(profile.vanishedDirs).toContain('src/old');
    expect(profile.vanishedDirs).not.toContain('src/kept');
  });
});
