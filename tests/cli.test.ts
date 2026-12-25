import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HELP, main, parseCliArgs, resolveToken } from '../src/cli/main.js';
import { git, Project } from './helpers/project.js';
import { text } from './helpers/text.js';

describe('the options', () => {
  it('of analyze reach the analysis', () => {
    const argv = ['analyze', '--repo', 'acme/shop', '--remote', 'upstream', '--token', 't', '--base', 'main,next', '--base', 'v1'];
    argv.push('--merge-method', 'squash', '--time-budget', '5000', '--stale-threshold', '0', '--max-files', '20', '--ci');
    argv.push('--ignore-hot-files', '*.lock', '--ignore-hot-files', 'dist/**', '--cwd', '/tmp', '--format', 'json', '--output', 'r.json');
    expect(parseCliArgs(argv)).toEqual({
      kind: 'analyze',
      token: 't',
      format: 'json',
      output: 'r.json',
      options: {
        repository: { owner: 'acme', repo: 'shop' },
        repoDir: path.resolve('/tmp'),
        remote: 'upstream',
        ciMode: true,
        mergeMethod: 'squash',
        timeBudgetMs: 5000,
        baseRefs: ['main', 'next', 'v1'],
        staleThreshold: 0,
        maxFilesPerPR: 20,
        ignoreHotFiles: ['*.lock', 'dist/**'],
      },
    });
  });

  it('of check-queue reach the check', () => {
    expect(parseCliArgs(['check-queue', '--pr', '12', '--base', 'next', '--merge-method', 'REBASE'])).toMatchObject({
      kind: 'check-queue',
      format: 'console',
      options: { prNumber: 12, baseRef: 'next', mergeMethod: 'rebase', repoDir: process.cwd() },
    });
  });

  it.each([
    [[], 'Missing command'],
    [['analyse'], 'Unknown command "analyse"'],
    [['analyze', 'extra'], 'Unexpected argument: extra'],
    [['analyze', '--nope'], "Unknown option '--nope'"],
    [['analyze', '--pr', '1'], '--pr is only for check-queue'],
    [['check-queue', '--pr', '1', '--max-files', '2'], '--max-files is only for analyze'],
    [['check-queue'], 'check-queue needs --pr'],
    [['check-queue', '--pr', '1', '--base', 'a,b'], 'only one --base'],
    [['analyze', '--repo', 'shop'], 'Invalid --repo: "shop" (expected owner/name)'],
    [['analyze', '--format', 'xml'], 'Invalid --format: "xml" (expected console, markdown, json)'],
    [['analyze', '--time-budget', '0'], 'Invalid --time-budget: "0" (expected an integer >= 1)'],
    [['analyze', '--max-files', '1e3'], 'Invalid --max-files: "1e3"'],
    [['analyze', '--max-files', ''], 'Invalid --max-files: ""'],
  ])('%j is rejected: %s', (argv, message) => {
    expect(() => parseCliArgs(argv)).toThrow(message);
  });

  it('are all in the help', () => {
    const source = fs.readFileSync(new URL('../src/cli/main.ts', import.meta.url), 'utf8');
    const options = [...source.matchAll(/^ {6}'?([a-z-]+)'?: \{ type: /gm)].map(([, name]) => name);
    expect(options.length).toBeGreaterThan(10);
    for (const option of options) expect(HELP).toContain(`--${option}`);
  });

  it('can leave the token to the environment or to gh', () => {
    const env = { GITHUB_TOKEN: 'from-github-token', GH_TOKEN: 'from-gh-token' };
    const gh = () => 'from-gh\n';
    expect(resolveToken(' explicit ', env, gh)).toBe('explicit');
    expect(resolveToken(undefined, env, gh)).toBe('from-github-token');
    expect(resolveToken(undefined, { GITHUB_TOKEN: ' ', GH_TOKEN: 'from-gh-token' }, gh)).toBe('from-gh-token');
    expect(resolveToken(undefined, {}, gh)).toBe('from-gh');
    expect(() => resolveToken(undefined, {}, () => undefined)).toThrow('No GitHub token');
  });
});

describe('the commands', () => {
  let project: Project;
  let output: string;

  beforeEach(() => {
    project = new Project({ 'app.ts': text() });
    output = '';
    vi.stubGlobal('fetch', project.fetch);
    vi.stubEnv('GITHUB_TOKEN', 'token');
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => Boolean((output += chunk)));
    vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    process.exitCode = undefined;
    project[Symbol.dispose]();
  });

  const run = (...args: string[]) => main([...args, '--repo', 'acme/shop', '--cwd', project.clone]);

  it('check-queue tells apart ready, blocked and unknown with the exit code', async () => {
    project.openPr(1, { files: { 'app.ts': text({ 2: 'one' }) } });
    project.openPr(2, { files: { 'app.ts': text({ 2: 'two' }) } });
    project.openPr(3, { parents: [], files: { 'orphan.ts': 'three\n' } });

    project.queues.main = { prs: [] };
    expect(await run('check-queue', '--pr', '2')).toBe(0);
    project.queues.main = { prs: [1] };
    expect(await run('check-queue', '--pr', '2')).toBe(1);
    project.queues.main = { prs: [3] };
    expect(await run('check-queue', '--pr', '2')).toBe(2);
    expect(output.match(/Verdict: .*/g)).toEqual([
      'Verdict:   READY TO ENQUEUE',
      'Verdict:   BLOCKED',
      'Verdict:   UNKNOWN (something could not be evaluated)',
    ]);
  });

  it('analyze writes the report in the format and the file that were asked for', async () => {
    project.openPr(1, { files: { 'app.ts': text({ 2: 'one' }) } });
    const file = path.join(project.dir, 'reports', 'triage.json');

    expect(await run('analyze', '--format', 'json', '--output', file)).toBe(0);
    expect(output).toBe('');
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toMatchObject({ repo: 'acme/shop', toolVersion: expect.any(String) });

    expect(await run('analyze', '--format', 'markdown')).toBe(0);
    expect(output).toContain('# 🚦 PR Triage Report: `acme/shop`');

    expect(await run('check-queue', '--pr', '1', '--format', 'json', '--output', file)).toBe(0);
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toMatchObject({ verdict: 'ready', candidate: { prNumber: 1 } });
  });

  it('only talk to the server of GitHub Enterprise when there is one', async () => {
    project.openPr(1, { files: { 'app.ts': text({ 2: 'one' }) } });
    git(project.clone, 'remote', 'set-url', 'origin', 'git@git.example.com:Acme/Shop.git');
    git(project.clone, 'config', 'core.sshCommand', `git upload-pack '${project.origin}' #`);
    git(project.clone, 'config', 'ssh.variant', 'simple');
    const fetch = vi.fn(project.fetch);
    vi.stubGlobal('fetch', fetch);
    vi.stubEnv('GITHUB_GRAPHQL_URL', 'https://git.example.com/api/graphql');

    expect(await run('analyze', '--token', 's3cret')).toBe(0);

    const requests = fetch.mock.calls.map(([url, init]) => [url, new Headers(init?.headers).get('authorization')]);
    expect(requests).toEqual([['https://git.example.com/api/graphql', 'Bearer s3cret']]);
  });

  it.skipIf(process.platform === 'win32')('ask gh for the token of the server that will receive it', async () => {
    const gh = path.join(project.dir, 'gh');
    fs.writeFileSync(gh, '#!/bin/sh\necho "token-of-$4"\n', { mode: 0o755 });
    vi.stubEnv('PATH', `${project.dir}:${process.env.PATH}`);
    vi.stubEnv('GITHUB_TOKEN', '');
    vi.stubEnv('GH_TOKEN', '');
    const fetch = vi.fn(project.fetch);
    vi.stubGlobal('fetch', fetch);

    await run('analyze');
    vi.stubEnv('GITHUB_GRAPHQL_URL', 'https://git.example.com/api/graphql');
    await run('analyze');

    const tokens = fetch.mock.calls.map(([, init]) => new Headers(init?.headers).get('authorization'));
    expect(tokens).toEqual(['Bearer token-of-github.com', 'Bearer token-of-git.example.com']);
  });

  it('end the process with their exit code, or with 2 and the reason when they fail', async () => {
    project.openPr(1, { state: 'CLOSED', files: { 'app.ts': text({ 2: 'one' }) } });
    const start = async (...args: string[]) => {
      vi.spyOn(process, 'argv', 'get').mockReturnValue(['node', 'pr-triage', ...args]);
      vi.resetModules();
      await import('../src/cli/index.js');
      return process.exitCode;
    };
    expect(await start('check-queue', '--pr', '1', '--repo', 'acme/shop', '--cwd', project.clone)).toBe(1);
    expect(await start('check-queue')).toBe(2);
    expect(process.stderr.write).toHaveBeenLastCalledWith('Error: check-queue needs --pr <number>\n');
  });

  it('take the repository from the remote', async () => {
    project.openPr(1, { files: { 'app.ts': text({ 2: 'one' }) } });
    git(project.clone, 'remote', 'add', 'upstream', 'git@github.com:acme/shop.git');
    // Instead of ssh, the program that ssh would run in GitHub
    git(project.clone, 'config', 'core.sshCommand', `git upload-pack '${project.origin}' #`);
    git(project.clone, 'config', 'ssh.variant', 'simple');

    expect(await main(['analyze', '--cwd', project.clone, '--remote', 'upstream'])).toBe(0);
    expect(output).toContain('PR TRIAGE: acme/shop');

    git(project.clone, 'remote', 'set-url', 'origin', 'https://user:s3cret@example.com/x');
    const error = main(['analyze', '--cwd', project.clone]);
    await expect(error).rejects.toThrow('Could not tell the repository from the URL of "origin" (https://***@example.com/x). Use --repo.');
    await expect(main(['analyze', '--cwd', project.dir])).rejects.toThrow('Not a git repository');
  });

  it('show the help and the version', async () => {
    expect(await main(['--help'])).toBe(0);
    expect(await main(['analyze', '-v'])).toBe(0);
    const { version } = JSON.parse(fs.readFileSync('package.json', 'utf8'));
    expect(output).toBe(`${HELP}\n${version}\n`);
  });
});
