import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { GitRunner } from '../../src/core/git-runner.js';
import { GitSandbox } from '../../src/core/git-sandbox.js';
import { buildPathProfile, canInteract, type PathProfile } from '../../src/core/pruner.js';
import { Project, type Changes } from '../helpers/project.js';

/** That no conflict is missed is checked with real merges in real-merges.test.ts; here, that the rest is pruned. */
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

  const profileOf = (changes: Changes): Promise<PathProfile> =>
    buildPathProfile(new GitRunner(sandbox), [main, project.commit('topic', { parents: [main], ...changes })]);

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
    const profileOnBase = async (branch: Changes, base: Changes) => {
      const head = project.commit('branch', { parents: [main], ...branch });
      const moved = project.commit('moved', { parents: [main], ...base });
      return buildPathProfile(new GitRunner(sandbox), [moved, moved], [moved, head]);
    };
    const deletesFile = { files: { 'src/a.ts': null } };
    const addsToDir = { files: { 'docs/guide/more.md': 'more\n' } };

    expect(canInteract(other, await profileOnBase(deletesFile, deletesFile))).toBe(true);
    expect(canInteract(other, await profileOnBase(addsToDir, { files: { 'docs/guide/intro.md': null } }))).toBe(true);
    expect(canInteract(other, await profileOnBase(deletesFile, addsToDir))).toBe(false);
  });

  it('are not incomplete when git fails', async () => {
    await expect(buildPathProfile(new GitRunner(sandbox), [main, 'f'.repeat(40)])).rejects.toThrow('git diff-tree failed');
  });

  it('includes what the branch changed itself when it is behind the base', async () => {
    const head = project.commit('old-branch', { parents: [main], files: { run: 'run faster\n' } });
    const base = project.commit('moved', { parents: [main], rename: { run: 'bin/run' } });
    const landed = project.commit('landed', { parents: [base], files: { 'bin/run': 'run faster\n' } });

    const profile = await buildPathProfile(new GitRunner(sandbox), [base, landed], [base, head]);

    expect([...profile.changedFiles]).toEqual(['bin/run']);
    expect([...profile.files]).toEqual(['bin/run', 'run']);
  });
});
