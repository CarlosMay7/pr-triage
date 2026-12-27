import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { COMMENT_MARKERS, readInputs, runAction } from '../src/action/main.js';
import { Project } from './helpers/project.js';
import { text } from './helpers/text.js';

const ACTION_YML = fs.readFileSync(new URL('../action.yml', import.meta.url), 'utf8');

/** The names of the entries of a section of action.yml, which are the lines with two spaces of indentation. */
function namesIn(section: string): string[] {
  const [, body] = new RegExp(`^${section}:\\n((?: .*\\n|\\n)+)`, 'm').exec(ACTION_YML)!;
  return [...body.matchAll(/^ {2}([a-z-]+):$/gm)].map(([, name]) => name);
}

describe('the Action', () => {
  let project: Project;
  let env: NodeJS.ProcessEnv;
  let log: string[];

  beforeEach(() => {
    project = new Project({ 'app.ts': text(), 'config.ts': text() });
    const temp = path.join(project.dir, 'runner');
    fs.mkdirSync(temp);
    log = [];
    env = {
      INPUT_TOKEN: 'token',
      INPUT_REPOSITORY: 'acme/shop',
      INPUT_WORKING_DIRECTORY: project.clone,
      RUNNER_TEMP: temp,
      GITHUB_OUTPUT: path.join(temp, 'output'),
      GITHUB_STEP_SUMMARY: path.join(temp, 'summary'),
    };
  });
  afterEach(() => project[Symbol.dispose]());

  async function run(inputs: Record<string, string>, fetch = project.fetch) {
    fs.writeFileSync(env.GITHUB_OUTPUT!, '');
    fs.writeFileSync(env.GITHUB_STEP_SUMMARY!, '');
    const exitCode = await runAction({ env: { ...env, ...inputs }, fetch, log: (line) => log.push(line) });
    const lines = fs.readFileSync(env.GITHUB_OUTPUT!, 'utf8').trim().split('\n');
    const outputs = Object.fromEntries(lines.map((line) => line.split(/=(.*)/, 2)));
    return { exitCode, outputs, summary: fs.readFileSync(env.GITHUB_STEP_SUMMARY!, 'utf8') };
  }

  it('analyze: gives the numbers, the summary and a comment that is updated', async () => {
    const old = project.sha('main');
    project.commit('main', { files: { 'config.ts': text({ 5: 'main' }) } });
    project.openPr(1, { files: { 'app.ts': text({ 2: 'one' }) } });
    project.openPr(2, { files: { 'app.ts': text({ 2: 'two' }) } });
    project.openPr(3, { parents: [old], files: { 'config.ts': text({ 5: 'three' }) } });
    project.openPr(4, { baseRefName: 'branch-1', files: { 'four.ts': 'four\n' } });
    const inputs = { INPUT_POST_COMMENT: 'true', INPUT_COMMENT_PR_NUMBER: '1' };

    await run(inputs);
    const { exitCode, outputs, summary } = await run(inputs);

    expect(exitCode).toBe(0);
    const { 'report-path': reportPath, ...numbers } = outputs;
    expect(numbers).toEqual({ partial: 'false', 'total-prs': '4', 'base-conflicts': '1', 'cross-conflicts': '1', 'merge-trains': '3' });
    expect(JSON.parse(fs.readFileSync(reportPath, 'utf8'))).toMatchObject({ repo: 'acme/shop' });
    expect(summary).toContain('# 🚦 PR Triage Report');
    expect(project.comments[1]).toHaveLength(1);
    expect(project.comments[1][0].body).toBe(`${COMMENT_MARKERS.analyze}\n${summary.trim()}`);
  });

  it('check-queue: only a PR that is ready passes, unless fail-on-blocked is false', async () => {
    project.openPr(1, { files: { 'app.ts': text({ 2: 'one' }) } });
    project.openPr(2, { files: { 'app.ts': text({ 2: 'two' }) } });
    project.openPr(3, { parents: [], files: { 'orphan.ts': 'three\n' } });
    const check = (queue: number[], inputs = {}) => {
      project.queues.main = { prs: queue };
      return run({ INPUT_MODE: 'check-queue', INPUT_PR_NUMBER: '2', ...inputs });
    };

    const ready = await check([]);
    expect(ready).toMatchObject({ exitCode: 0, outputs: { verdict: 'ready', 'can-enqueue': 'true', partial: 'false' } });
    expect(log.join('\n')).not.toContain('::error::');

    const blocked = await check([1]);
    expect(blocked).toMatchObject({ exitCode: 1, outputs: { verdict: 'blocked', 'can-enqueue': 'false', 'total-prs': '2', 'cross-conflicts': '1' } });
    expect(blocked.summary).toContain('💥 Blocked');
    expect(log.at(-1)).toBe('::error::PR #2 is not ready for the merge queue: Conflicts with queued PR #1 (position 1) in app.ts');

    const unknown = await check([3]);
    expect(unknown).toMatchObject({ exitCode: 1, outputs: { verdict: 'unknown', 'can-enqueue': 'false', partial: 'true' } });

    expect(await check([1], { INPUT_FAIL_ON_BLOCKED: 'false' })).toMatchObject({ exitCode: 0, outputs: { verdict: 'blocked' } });
  });

  it('comments on the PR that it checks, apart from the comment of analyze', async () => {
    project.openPr(1, { files: { 'app.ts': text({ 2: 'one' }) } });
    await run({ INPUT_POST_COMMENT: 'true', INPUT_COMMENT_PR_NUMBER: '1' });
    await run({ INPUT_MODE: 'check-queue', INPUT_PR_NUMBER: '1', INPUT_POST_COMMENT: 'true' });

    const markers = project.comments[1].map((comment) => comment.body.split('\n')[0]);
    expect(markers).toEqual([COMMENT_MARKERS.analyze, COMMENT_MARKERS['check-queue']]);
  });

  it('writes only where it was asked to, in the server of GitHub Enterprise when there is one', async () => {
    project.openPr(1, { files: { 'app.ts': text({ 2: 'one' }) } });
    const fetch = vi.fn(project.fetch);
    const inputs = { INPUT_WRITE_SUMMARY: 'false', INPUT_POST_COMMENT: 'true', INPUT_COMMENT_PR_NUMBER: '1' };
    const urls = { GITHUB_GRAPHQL_URL: 'https://git.example.com/api/graphql', GITHUB_API_URL: 'https://git.example.com/api/v3' };

    const { summary } = await run({ ...inputs, ...urls }, fetch);

    expect(summary).toBe('');
    expect(fetch.mock.calls.map(([url]) => String(url).split('/repos/')[0])).toEqual([urls.GITHUB_GRAPHQL_URL, urls.GITHUB_API_URL, urls.GITHUB_API_URL]);
  });

  it('ends the step with its exit code, or with 2 and the reason when something is wrong', async () => {
    project.openPr(1, { state: 'CLOSED', files: { 'app.ts': text({ 2: 'one' }) } });
    const stdout = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    vi.stubGlobal('fetch', project.fetch);
    const start = async (inputs: Record<string, string>) => {
      for (const [name, value] of Object.entries(inputs)) vi.stubEnv(name, value);
      vi.resetModules();
      await import('../src/action/index.js');
      return process.exitCode;
    };
    try {
      expect(await start({ ...(env as Record<string, string>), INPUT_MODE: 'check-queue', INPUT_PR_NUMBER: '1' })).toBe(1);
      expect(await start({ INPUT_PR_NUMBER: '' })).toBe(2);
      expect(stdout).toHaveBeenLastCalledWith('::error::The mode "check-queue" needs "pr-number"\n');
    } finally {
      process.exitCode = undefined;
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
      stdout.mockRestore();
    }
  });

  it('does not fail when it cannot comment, as in the PRs that come from a fork', async () => {
    project.openPr(1, { files: { 'app.ts': text({ 2: 'one' }) } });
    const readOnly: typeof fetch = async (url, init) =>
      String(url).includes('/comments') ? new Response('Resource not accessible\nby integration', { status: 403 }) : project.fetch(url, init);

    const { exitCode, outputs } = await run({ INPUT_MODE: 'check-queue', INPUT_PR_NUMBER: '1', INPUT_POST_COMMENT: 'true' }, readOnly);

    expect([exitCode, outputs.verdict]).toEqual([0, 'ready']);
    expect(log.at(-1)).toMatch(/^::warning::The report could not be posted as a comment\..*Resource not accessible%0Aby integration$/);
  });

  it('does not let the title of a PR run workflow commands', async () => {
    project.openPr(1, { title: '\n::set-env name=PATH::/tmp/evil ##[add-path]/tmp/evil', files: { 'app.ts': text({ 2: 'one' }) } });

    await run({});

    const [, token] = /^::stop-commands::(.+)$/m.exec(log[0])!;
    const between = log[0].slice(0, log[0].indexOf(`\n::${token}::`));
    expect(between).toContain('evil');
    expect(log.join('\n').replace(between, '')).not.toContain('evil');
  });

  it('cuts the comment and the summary to the sizes that GitHub accepts', async () => {
    for (let n = 1; n <= 8; n++) project.openPr(n, { title: 'ñ'.repeat(100_000), files: { [`${n}.ts`]: `${n}\n` } });
    const { summary } = await run({ INPUT_POST_COMMENT: 'true', INPUT_COMMENT_PR_NUMBER: '1' });
    expect(Buffer.byteLength(summary)).toBeGreaterThan(900_000);
    expect(Buffer.byteLength(summary)).toBeLessThanOrEqual(1024 * 1024);

    const [{ body }] = project.comments[1];
    expect(body.length).toBeLessThanOrEqual(65_536);
    expect(body).toContain('The report was cut here');
  });
});

describe('the inputs', () => {
  const required = { INPUT_TOKEN: 't', INPUT_REPOSITORY: 'acme/shop' };

  it('are all declared, passed and read', () => {
    const declared = namesIn('inputs');
    const passed = [...ACTION_YML.matchAll(/^ +(INPUT_\w+): \$\{\{ inputs\.([a-z-]+) \}\}$/gm)];
    expect(passed.map(([, , name]) => name).sort()).toEqual([...declared].sort());
    for (const [, variable, name] of passed) expect(variable).toBe(`INPUT_${name.replaceAll('-', '_').toUpperCase()}`);

    const read = new Set<string>();
    const env = new Proxy(required as NodeJS.ProcessEnv, { get: (target, key: string) => (read.add(key), target[key]) });
    readInputs(env);
    readInputs(new Proxy({ ...required, INPUT_MODE: 'check-queue', INPUT_PR_NUMBER: '1' } as NodeJS.ProcessEnv, {
      get: (target, key: string) => (read.add(key), target[key]),
    }));
    expect([...read].filter((key) => key.startsWith('INPUT_')).sort()).toEqual(passed.map(([, variable]) => variable).sort());
  });

  it('have in action.yml the defaults that a queue check needs', () => {
    const defaults = [...ACTION_YML.matchAll(/^ {2}([a-z-]+):\n.*\n {4}default: '(.*)'$/gm)];
    const env = Object.fromEntries(defaults.map(([, name, value]) => [`INPUT_${name.replaceAll('-', '_').toUpperCase()}`, value]));
    expect(readInputs({ ...env, ...required, INPUT_MODE: 'check-queue', INPUT_PR_NUMBER: '1' })).toMatchObject({
      failOnBlocked: true,
      writeSummary: true,
      commentOn: undefined,
      options: { baseRef: undefined, mergeMethod: undefined, timeBudgetMs: 300_000 },
    });
  });

  it('reach the analysis', () => {
    const inputs = {
      ...required,
      INPUT_MODE: '',
      INPUT_BASE_BRANCHES: 'main, next',
      INPUT_MERGE_METHOD: 'squash',
      INPUT_STALE_THRESHOLD: '3',
      INPUT_MAX_FILES_PER_PR: '40',
      INPUT_TIME_BUDGET_MS: '9000',
      INPUT_IGNORE_HOT_FILES: '*.lock\ndist/**',
      INPUT_WRITE_SUMMARY: 'false',
      INPUT_WORKING_DIRECTORY: 'repo',
      GITHUB_GRAPHQL_URL: 'https://git.example.com/api/graphql',
    };
    expect(readInputs(inputs)).toEqual({
      mode: 'analyze',
      writeSummary: false,
      commentOn: undefined,
      options: {
        repository: { owner: 'acme', repo: 'shop' },
        token: 't',
        graphqlUrl: 'https://git.example.com/api/graphql',
        repoDir: path.resolve('repo'),
        ciMode: true,
        mergeMethod: 'squash',
        timeBudgetMs: 9000,
        baseRefs: ['main', 'next'],
        staleThreshold: 3,
        maxFilesPerPR: 40,
        ignoreHotFiles: ['*.lock', 'dist/**'],
      },
    });
  });

  it.each([
    [{ INPUT_TOKEN: '' }, '"token" is empty'],
    [{ INPUT_REPOSITORY: 'shop' }, 'Invalid repository'],
    [{ INPUT_MODE: 'check' }, 'Invalid mode: "check" (expected analyze, check-queue)'],
    [{ INPUT_MODE: 'check-queue' }, 'needs "pr-number"'],
    [{ INPUT_MODE: 'check-queue', INPUT_PR_NUMBER: '1', INPUT_BASE_BRANCHES: 'a,b' }, 'only one branch'],
    [{ INPUT_POST_COMMENT: 'true' }, '"post-comment" needs "comment-pr-number"'],
    [{ INPUT_POST_COMMENT: 'yes' }, 'Invalid post-comment: "yes" (expected true, false)'],
  ])('%j are rejected: %s', (inputs, message) => {
    expect(() => readInputs({ ...required, ...inputs })).toThrow(message);
  });

  it('have an output for each value that action.yml declares', async () => {
    const declared = namesIn('outputs').sort();
    using project = new Project({ 'app.ts': text() });
    project.openPr(1, { files: { 'app.ts': text({ 2: 'one' }) } });
    const output = path.join(project.dir, 'output');
    const env = { ...required, INPUT_WORKING_DIRECTORY: project.clone, GITHUB_OUTPUT: output };
    const options = { fetch: project.fetch, log: vi.fn() };

    await runAction({ ...options, env });
    await runAction({ ...options, env: { ...env, INPUT_MODE: 'check-queue', INPUT_PR_NUMBER: '1' } });

    const written = fs.readFileSync(output, 'utf8').match(/^[a-z-]+(?==)/gm)!;
    expect([...new Set(written)].sort()).toEqual(declared);
    const given = [...ACTION_YML.matchAll(/^ {2}([a-z-]+):\n.*\n {4}value: \$\{\{ steps\.triage\.outputs\.\1 \}\}$/gm)];
    expect(given.map(([, name]) => name).sort()).toEqual(declared);
  });
});
