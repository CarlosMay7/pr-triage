import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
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
    project.openPr(1, { files: { 'app.ts': text({ 2: 'one' }) } });
    project.openPr(2, { files: { 'app.ts': text({ 2: 'two' }) } });
    project.queues.main = { prs: [1] };
    project.commit('main', { files: { 'new.ts': 'new\n' } });
    // Settings that make a normal fetch write references, tags or maintenance files
    git(project.clone, 'config', '--add', 'remote.origin.fetch', '+refs/pull/*/head:refs/remotes/origin/pr/*');
    git(project.clone, 'config', 'remote.origin.tagOpt', '--tags');
    git(project.clone, 'config', 'gc.auto', '1');
    git(project.clone, 'config', 'maintenance.strategy', 'incremental');
    git(project.origin, 'tag', 'v1', 'main');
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
    project.openPr(8, { files: { 'old/a.ts': text({ 5: 'eight' }), 'old/b.ts': 'eight\n' } });
    const expected = results(await project.analyze());
    expect(expected.pairs).toEqual({ '1-2': 'conflict', '3-4': 'conflict', '5-6': 'conflict', '7-8': 'conflict' });

    const config = (key: string, value: string) => git(project.clone, 'config', key, value);
    config('merge.ours.driver', 'true'); // the recipe of the Git book
    config('merge.default', 'union');
    config('merge.renames', 'false');
    config('merge.directoryRenames', 'true');
    config('user.useConfigOnly', 'true');
    config('core.attributesFile', path.join(project.dir, 'attributes'));
    fs.writeFileSync(path.join(project.dir, 'attributes'), '* merge=union\n');
    fs.writeFileSync(path.join(project.clone, '.gitattributes'), '* merge=union\n');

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
    git(special, 'worktree', 'add', '-q', '--detach', path.join(project.dir, 'worktree'));
    expect(results(await project.analyze({ repoDir: path.join(project.dir, 'worktree') }))).toEqual(expected);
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
    expect(git(shallow, 'rev-parse', '--is-shallow-repository')).toBe('false');
  });

  it('has to be of the repository that is analysed', async () => {
    using project = new Project({ 'app.ts': text() });
    project.openPr(1, { files: { 'app.ts': text({ 2: 'one' }) } });
    git(project.clone, 'remote', 'rename', 'origin', 'upstream');
    git(project.clone, 'remote', 'add', 'origin', 'git@github.com:me/shop.git');
    git(project.clone, 'remote', 'add', 'work', 'https://git.example.com/acme/shop.git');

    await expect(project.analyze()).rejects.toThrow('"origin" points to me/shop, not to acme/shop. Use --remote');
    await expect(project.analyze({ remote: 'work' })).rejects.toThrow('GITHUB_GRAPHQL_URL=https://git.example.com/api/graphql');
    await expect(project.analyze({ remote: 'nope' })).rejects.toThrow('no remote called "nope"');
    await expect(project.analyze({ remote: '--upload-pack=x' })).rejects.toThrow('Invalid git remote name');
    await expect(project.analyze({ repoDir: project.dir })).rejects.toThrow('Not a git repository');
    expect((await project.analyzeMain({ remote: 'upstream' })).diagnostics).toHaveLength(1);
  });
});

describe('the temporary files', () => {
  /** Runs `during` in the middle of an analysis and tells whether the files were there before and after it. */
  async function filesAround(during: () => void): Promise<{ before: boolean; after: boolean; atTheEnd: boolean }> {
    using project = new Project({ 'app.ts': text() });
    const options = { owner: 'acme', repo: 'shop', repoDir: project.clone };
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

  it.each(['SIGINT', 'SIGTERM'] as const)('are deleted when %s interrupts the analysis', async (signal) => {
    const keepAlive = () => undefined;
    process.on(signal, keepAlive); // without other listeners the signal ends the process, which here is the test runner
    try {
      const interrupt = () => process.emit(signal, signal);
      expect(await filesAround(interrupt)).toEqual({ before: true, after: false, atTheEnd: false });
    } finally {
      process.off(signal, keepAlive);
    }
  });
});
