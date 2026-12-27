import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { GitRunner } from '../../src/core/git-runner.js';
import { GitSandbox } from '../../src/core/git-sandbox.js';
import { buildPathProfile, canInteract, type PathProfile } from '../../src/core/pruner.js';
import { Project, type Changes } from '../helpers/project.js';

/** The rules, one by one. real-merges.test.ts compares the whole with real merges, but it does not need all of them. */
describe('path profiles', () => {
  let project: Project;
  let sandbox: GitSandbox;
  let main: string;

  beforeAll(() => {
    project = new Project({ 'src/a.ts': 'a\n', 'src/b.ts': 'b\n', 'docs/guide/intro.md': 'intro\n', run: 'run\n' });
    main = project.sha('main');
    sandbox = new GitSandbox(project.origin);
  });
  afterAll(() => {
    sandbox.dispose();
    project[Symbol.dispose]();
  });

  /** The profile of a branch with one commit, before or after the base has changed too. */
  const profileOf = (changes: Changes, baseChanges?: Changes): Promise<PathProfile> => {
    const head = project.commit('topic', { parents: [main], ...changes });
    if (!baseChanges) return buildPathProfile(new GitRunner(sandbox), { landed: [main, head], commits: new Set([head]) });
    const base = project.commit('moved', { parents: [main], ...baseChanges });
    // What lands is not important in these tests, only what the branch and the base have changed
    return buildPathProfile(new GitRunner(sandbox), { landed: [base, base], commits: new Set([head]), branches: [base, head] });
  };

  it.each<[expected: boolean, description: string, a: Changes, b: Changes]>([
    [true, 'the same file', { files: { 'src/a.ts': '1\n' } }, { files: { 'src/a.ts': null } }],
    [true, 'a file moved by one and changed by the other', { rename: { 'src/a.ts': 'lib/a.ts' } }, { files: { 'src/a.ts': '2\n' } }],
    [true, 'a file where the other needs a directory', { files: { new: '1\n' } }, { files: { 'new/x.ts': '2\n' } }],
    [true, 'a file added to a directory that the other moves', { rename: { src: 'lib' } }, { files: { 'src/c.ts': 'c\n' } }],
    [true, 'a file added below a directory that the other deletes', { files: { 'docs/guide/intro.md': null } }, { files: { 'docs/guide/more/x.md': 'x\n' } }],
    [false, 'different files of the same directory', { files: { 'src/a.ts': '1\n' } }, { files: { 'src/b.ts': '2\n' } }],
    [false, 'a file added to a directory that the other moves in part', { rename: { 'src/a.ts': 'lib/a.ts' } }, { files: { 'src/c.ts': 'c\n' } }],
    [false, 'names that only start the same', { files: { 'src/a.ts': null } }, { files: { 'src/a.tsx': 'x\n' } }],
  ])('can interact: %s for %s', async (expected, _description, a, b) => {
    const [profileA, profileB] = [await profileOf(a), await profileOf(b)];
    expect([canInteract(profileA, profileB), canInteract(profileB, profileA)]).toEqual([expected, expected]);
  });

  it('are compared with everything when the base has deleted something that the branch changes', async () => {
    const other = await profileOf({ files: { 'other.ts': 'other\n' } });
    const deletesFile = { files: { 'src/a.ts': null } };
    const addsToDir = { files: { 'docs/guide/more.md': 'more\n' } };

    expect(canInteract(other, await profileOf(deletesFile, deletesFile))).toBe(true);
    expect(canInteract(other, await profileOf(addsToDir, { files: { 'docs/guide/intro.md': null } }))).toBe(true);
    expect(canInteract(other, await profileOf(deletesFile, addsToDir))).toBe(false);
  });

  it('are compared with everything when there are several merge bases', async () => {
    const side = project.commit('side', { parents: [main], files: { 'side.ts': 'side\n' } });
    const base = project.commit('base', { parents: [main], files: { 'base.ts': 'base\n' } });
    const both = { 'side.ts': 'side\n', 'base.ts': 'base\n' };
    const branches: [string, string] = [
      project.commit('base', { parents: [base, side], files: both }),
      project.commit('side', { parents: [side, base], files: both }),
    ];
    const profile = await buildPathProfile(new GitRunner(sandbox), { landed: [main, main], commits: new Set(), branches });

    expect(profile.interactsWithAll).toBe(true);
  });

  it('are compared when they share a commit that is not in the base', async () => {
    const [a, b] = [await profileOf({ files: { 'a.ts': 'a\n' } }), await profileOf({ files: { 'b.ts': 'b\n' } })];
    expect(canInteract(a, b)).toBe(false);
    b.commits = b.commits.union(a.commits);
    expect(canInteract(a, b)).toBe(true);
  });

  it('are not incomplete when git fails', async () => {
    const change = { landed: [main, 'f'.repeat(40)] as [string, string], commits: new Set<string>() };
    await expect(buildPathProfile(new GitRunner(sandbox), change)).rejects.toThrow('git diff-tree failed');
  });

  it('includes what the branch changed itself when it is behind the base', async () => {
    const head = project.commit('old-branch', { parents: [main], files: { run: 'run faster\n' } });
    const base = project.commit('moved', { parents: [main], rename: { run: 'bin/run' } });
    const landed = project.commit('landed', { parents: [base], files: { 'bin/run': 'run faster\n' } });

    const change = { landed: [base, landed] as [string, string], commits: new Set([head]), branches: [base, head] as [string, string] };
    const profile = await buildPathProfile(new GitRunner(sandbox), change);

    expect([...profile.changedFiles]).toEqual(['bin/run']);
    expect([...profile.files]).toEqual(['bin/run', 'run']);
  });
});
