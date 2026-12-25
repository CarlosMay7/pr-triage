import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { GitRunner } from '../src/core/git-runner.js';
import { GitSandbox } from '../src/core/git-sandbox.js';
import { withTriageSession } from '../src/session.js';
import type { TriageReport } from '../src/types.js';
import { git, pairResults, Project, trainsOf } from './helpers/project.js';
import { text } from './helpers/text.js';

/** Path and content of every file of a directory. */
function snapshot(dir: string): Record<string, string> {
  const files = fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile());
  const hash = (file: string) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  return Object.fromEntries(files.map(({ parentPath, name }) => path.join(parentPath, name)).map((file) => [file, hash(file)]));
}

function results({ reportsByBase: { main } }: TriageReport) {
  const base = main.diagnostics.map((d) => [d.prNumber, d.baseEvaluation.status]);
  return { base, pairs: pairResults(main), trains: trainsOf(main) };
}

describe('the clone of the user', () => {
  it('is not modified in any way', async () => {
    using project = new Project({ 'app.ts': text() });
    // With gc.auto=1, git starts a gc when there are two loose objects that begin with 17, like these files
    project.openPr(1, { files: { 'app.ts': text({ 2: 'one' }), 'a.txt': '263\n', 'b.txt': '410\n' } });
    project.openPr(2, { files: { 'app.ts': text({ 2: 'two' }) } });
    project.queues.main = { prs: [1] };
    project.commit('main', { files: { 'new.ts': 'new\n' } });
    // Settings that make a normal fetch write references, tags or maintenance files
    git(project.clone, 'config', '--add', 'remote.origin.fetch', '+refs/pull/*/head:refs/remotes/origin/pr/*');
    git(project.clone, 'config', '--add', 'remote.origin.fetch', '+*:refs/remotes/all/*');
    git(project.clone, 'config', 'remote.origin.tagOpt', '--tags');
    git(project.clone, 'config', 'gc.auto', '1');
    git(project.clone, 'config', 'gc.autoDetach', 'false');
    git(project.origin, 'tag', 'v1', 'main');
    // Git 2.52 runs it in every fetch
    fs.writeFileSync(path.join(project.clone, '.git', 'hooks', 'reference-transaction'), '#!/bin/sh\ntouch .git/hook\n', { mode: 0o755 });
    const before = snapshot(project.clone);

    const report = await project.analyzeMain();
    const check = await project.checkQueue(2);

    expect([pairResults(report), check.verdict]).toEqual([{ '1-2': 'conflict' }, 'blocked']);
    expect(snapshot(project.clone)).toEqual(before);
  });

  it('does not change the results with its settings, attributes or merge drivers', async () => {
    using project = new Project({
      '.gitattributes': 'package-lock.json merge=ours\nCHANGELOG.md merge=union\n',
      'package-lock.json': text(),
      'CHANGELOG.md': text(),
      'app.ts': text(),
      'old/a.ts': text(),
    });
    // Two PRs for each file: GitHub ignores .gitattributes, so all of them conflict
    const files = ['package-lock.json', 'CHANGELOG.md', 'app.ts'];
    for (const [i, file] of files.entries()) {
      for (const n of [1, 2]) project.openPr(2 * i + n, { files: { [file]: text({ 2: `${n}` }) } });
    }
    project.openPr(7, { rename: { old: 'new' } });
    project.openPr(8, { files: { 'old/a.ts': text({ 5: 'eight' }) } });
    project.openPr(9, { files: { 'old/b.ts': 'nine\n' } });
    const expected = results(await project.analyze());
    expect(expected.pairs).toEqual({ '1-2': 'conflict', '3-4': 'conflict', '5-6': 'conflict', '7-8': 'clean', '7-9': 'conflict' });

    const config = (key: string, value: string) => git(project.clone, 'config', key, value);
    config('merge.ours.driver', 'true'); // the recipe of the Git book
    config('merge.default', 'union');
    config('attr.tree', 'HEAD');
    config('merge.renames', 'false');
    config('merge.directoryRenames', 'true');
    config('user.useConfigOnly', 'true');
    config('core.attributesFile', path.join(project.dir, 'attributes'));
    fs.writeFileSync(path.join(project.dir, 'attributes'), '* merge=union\n');
    for (const file of ['.gitattributes', '.git/info/attributes']) {
      fs.writeFileSync(path.join(project.clone, file), '* merge=union\n');
    }

    expect(results(await project.analyze())).toEqual(expected);
  });

  it('keeps the settings of the environment, where a CI can put its credentials', async () => {
    using project = new Project({ 'app.ts': text() });
    project.openPr(1, { files: { 'app.ts': text({ 2: 'one' }) } });
    git(project.clone, 'remote', 'set-url', 'origin', 'https://github.invalid/acme/shop.git');
    vi.stubEnv('GIT_CONFIG_COUNT', '1');
    vi.stubEnv('GIT_CONFIG_KEY_0', `url.${project.origin}.insteadOf`);
    vi.stubEnv('GIT_CONFIG_VALUE_0', 'https://github.invalid/acme/shop.git');
    try {
      expect((await project.analyzeMain()).diagnostics).toHaveLength(1);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('can be a subdirectory or a linked worktree, in a path with special characters', async () => {
    using project = new Project({ 'src/app.ts': text() });
    project.openPr(1, { files: { 'src/app.ts': text({ 2: 'one' }) } });
    const expected = results(await project.analyze());

    expect(results(await project.analyze({ repoDir: path.join(project.clone, 'src') }))).toEqual(expected);
    // The separator of the lists of paths is ';' on Windows, where ':' and '"' cannot be in a name
    const special = path.join(project.dir, process.platform === 'win32' ? "it's; ñ" : `it's: "ñ"`);
    git(project.dir, 'clone', '-q', project.origin, special);
    const worktree = path.join(project.dir, 'worktree');
    git(special, 'worktree', 'add', '-q', '--detach', worktree);
    expect(results(await project.analyze({ repoDir: worktree }))).toEqual(expected);
    // Without its objects, git would download everything again
    const sandbox = new GitSandbox(worktree);
    const { exitCode } = await new GitRunner(sandbox).exec(['cat-file', '-e', project.sha('main')]);
    sandbox.dispose();
    expect(exitCode).toBe(0);
  });

  it.runIf(process.platform === 'win32')('cannot replace git with a git.exe of its own', async () => {
    using project = new Project({ 'app.ts': text() });
    project.openPr(1, { files: { 'app.ts': text({ 2: 'one' }) } });
    const anotherProgram = path.join(process.env.SystemRoot!, 'System32', 'whoami.exe');
    fs.copyFileSync(anotherProgram, path.join(project.clone, 'git.exe'));

    vi.stubEnv('NoDefaultCurrentDirectoryInExePath', undefined);
    await expect(project.analyze()).rejects.toThrow('Not a git repository'); // Windows runs the one of the clone
    vi.unstubAllEnvs();
    expect((await project.analyzeMain()).diagnostics).toHaveLength(1);
  });

  it('can have its submodules, which change how Git merges them', async () => {
    using project = new Project({ 'app.ts': text() });
    vi.stubEnv('GIT_CONFIG_COUNT', '1');
    vi.stubEnv('GIT_CONFIG_KEY_0', 'protocol.file.allow');
    vi.stubEnv('GIT_CONFIG_VALUE_0', 'always');
    try {
      using library = new Project({ 'lib.ts': 'v0\n' });
      const versions = [1, 2, 3].map((n) => library.commit('main', { files: { 'lib.ts': `v${n}\n` } }));
      const gitmodules = `[submodule "lib"]\n\tpath = lib\n\tignore = all\n\turl = ${pathToFileURL(library.origin).href}\n`;
      project.commit('main', { files: { '.gitmodules': gitmodules }, submodules: { lib: versions[0] } });
      project.openPr(1, { submodules: { lib: versions[1] } });
      project.openPr(2, { submodules: { lib: versions[2] } });
      const recursive = path.join(project.dir, 'recursive');
      git(project.dir, 'clone', '-q', '--recurse-submodules', project.origin, recursive);

      // One that the clone does not have, and that git would download into it
      project.openPr(3, { submodules: { lib: library.commit('main', { files: { 'lib.ts': 'v4\n' } }) } });
      const before = snapshot(recursive);

      // With its commits at hand, Git would see that one version contains the other one. GitHub does not have them
      expect(results(await project.analyze({ repoDir: recursive })).pairs).toEqual({ '1-2': 'conflict', '1-3': 'conflict', '2-3': 'conflict' });
      expect(snapshot(recursive)).toEqual(before);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('can be partial: the files that are missing are downloaded, but not into it', async () => {
    using project = new Project({ 'app.ts': text(), 'lib/a.ts': text() });
    project.openPr(1, { files: { 'app.ts': text({ 2: 'one' }) } });
    project.openPr(2, { files: { 'app.ts': text({ 9: 'two' }) } });
    project.commit('main', { rename: { lib: 'src' } });
    git(project.origin, 'config', 'uploadpack.allowFilter', 'true');
    const expected = results(await project.analyze());
    for (const filter of ['blob:none', 'tree:0']) {
      const partial = path.join(project.dir, filter.replace(':', '-'));
      git(project.dir, 'clone', '-q', '--no-checkout', `--filter=${filter}`, pathToFileURL(project.origin).href, partial);
      const before = snapshot(partial);

      expect(results(await project.analyze({ repoDir: partial }))).toEqual(expected);
      expect(snapshot(partial)).toEqual(before);
    }
  });

  it('has to be complete: a shallow one is rejected, or completed in CI', async () => {
    using project = new Project({ 'app.ts': text() });
    project.openPr(1, { files: { 'app.ts': text({ 2: 'one' }) } });
    project.commit('main', { files: { 'app.ts': text({ 2: 'main' }) } });
    const shallow = path.join(project.dir, 'shallow');
    git(project.dir, 'clone', '-q', '--depth=1', pathToFileURL(project.origin).href, shallow);

    await expect(project.analyze({ repoDir: shallow })).rejects.toThrow(/clone is shallow.*--ci/);
    const report = await project.analyzeMain({ repoDir: shallow, ciMode: true });

    expect(report.diagnostics[0].baseEvaluation.status).toBe('conflict');
    expect(git(shallow, 'rev-list', '--count', 'HEAD')).toBe('2'); // the whole history is in the clone
  });

  it('has to be of the repository that is analysed', async () => {
    using project = new Project({ 'app.ts': text() });
    project.openPr(1, { files: { 'app.ts': text({ 2: 'one' }) } });
    git(project.clone, 'remote', 'rename', 'origin', 'upstream');
    git(project.clone, 'remote', 'add', 'origin', 'git@github.com:me/shop.git');
    git(project.clone, 'remote', 'add', 'work', 'https://git.example.com/acme/shop.git');

    await expect(project.analyze()).rejects.toThrow('"origin" points to me/shop, not to acme/shop. Use --remote');
    await expect(project.analyze({ remote: 'work' })).rejects.toThrow('is on git.example.com, not on github.com');
    await expect(project.analyze({ remote: 'nope' })).rejects.toThrow('no remote called "nope"');
    git(project.clone, 'remote', 'add', 'offline', path.join(project.dir, 'offline.git'));
    await expect(project.analyze({ remote: 'offline' })).rejects.toThrow('Could not read the branches from "offline"');
    await expect(project.analyze({ remote: '--upload-pack=x' })).rejects.toThrow('Invalid git remote name');
    await expect(project.analyze({ repoDir: project.dir })).rejects.toThrow('Not a git repository');
    expect((await project.analyzeMain({ remote: 'upstream' })).diagnostics).toHaveLength(1);
  });
});

describe('the temporary files', () => {
  /** Runs `during` in the middle of an analysis and tells whether the files were there before and after it. */
  async function filesAround(during: () => void): Promise<{ before: boolean; after: boolean; atTheEnd: boolean }> {
    using project = new Project({ 'app.ts': text() });
    const options = { repository: { owner: 'acme', repo: 'shop' }, token: 't', repoDir: project.clone };
    let temp = '';
    const seen = { before: false, after: true };
    await withTriageSession(options, async ({ sandbox }) => {
      temp = sandbox.tempDir;
      seen.before = fs.existsSync(temp);
      during();
      seen.after = fs.existsSync(temp);
    }).catch(() => undefined);
    return { ...seen, atTheEnd: fs.existsSync(temp) };
  }

  it('are deleted at the end, also when the analysis fails', async () => {
    expect(await filesAround(() => undefined)).toEqual({ before: true, after: true, atTheEnd: false });
    const fail = () => {
      throw new Error('boom');
    };
    expect(await filesAround(fail)).toMatchObject({ before: true, atTheEnd: false });
  });

  it.each(['SIGINT', 'SIGTERM', 'SIGHUP'] as const)('are deleted when %s interrupts the analysis, and the process ends', async (signal) => {
    const kill = vi.spyOn(process, 'kill').mockReturnValue(true); // the process is the test runner
    try {
      expect(await filesAround(() => process.emit(signal, signal))).toEqual({ before: true, after: false, atTheEnd: false });
      expect(kill.mock.calls).toEqual([[process.pid, signal]]);
      expect(process.listenerCount(signal)).toBe(0);
    } finally {
      kill.mockRestore();
    }
  });
});
