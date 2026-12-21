import { describe, it, expect, vi, afterEach } from 'vitest';
import * as path from 'node:path';
import {
  formatHelp,
  formatReport,
  main,
  parseCliArgs,
  parseOwnerRepo,
  parseRemoteRepo,
  redactUrlCredentials,
  resolveToken,
} from '../../src/cli/index.js';
import type { TriageReport } from '../../src/types.js';

function makeMinimalReport(): TriageReport {
  return {
    repo: 'org/repo',
    toolVersion: '0.1.0',
    timestamp: '2026-12-21T00:00:00.000Z',
    gitVersion: 'git version 2.45.0',
    gitExecutionMode: 'native-trees-2.45+',
    effectiveGitConfig: {
      'gc.auto': '0',
      'merge.directoryRenames': 'conflict',
      'core.quotePath': 'false',
    },
    assumedMergeMethod: 'merge',
    executionTimeMs: 42,
    partial: false,
    skippedPRs: [],
    reportsByBase: {},
  };
}

describe('CLI helpers and argument parsing', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('parseRemoteRepo', () => {
    it('parses HTTPS, HTTP, SSH, and SCP-style remote URLs with or without .git', () => {
      expect(parseRemoteRepo('https://github.com/CarlosMay7/pr-triage.git')).toEqual({
        owner: 'CarlosMay7',
        repo: 'pr-triage',
      });
      expect(parseRemoteRepo('https://github.com/CarlosMay7/pr-triage')).toEqual({
        owner: 'CarlosMay7',
        repo: 'pr-triage',
      });
      expect(parseRemoteRepo('https://github.com/CarlosMay7/pr-triage/')).toEqual({
        owner: 'CarlosMay7',
        repo: 'pr-triage',
      });
      expect(parseRemoteRepo('http://github.com/org/my-repo.git')).toEqual({
        owner: 'org',
        repo: 'my-repo',
      });
      expect(parseRemoteRepo('git@github.com:CarlosMay7/pr-triage.git')).toEqual({
        owner: 'CarlosMay7',
        repo: 'pr-triage',
      });
      expect(parseRemoteRepo('git@github.com:CarlosMay7/pr-triage')).toEqual({
        owner: 'CarlosMay7',
        repo: 'pr-triage',
      });
      expect(parseRemoteRepo('ssh://git@github.com/org/repo.git')).toEqual({
        owner: 'org',
        repo: 'repo',
      });
      expect(parseRemoteRepo('ssh://git@github.com:22/org/repo.git')).toEqual({
        owner: 'org',
        repo: 'repo',
      });
      expect(parseRemoteRepo('https://github.com/org/toolkit.git')).toEqual({
        owner: 'org',
        repo: 'toolkit',
      });
    });

    it('returns null for local paths and malformed URLs', () => {
      expect(parseRemoteRepo('')).toBeNull();
      expect(parseRemoteRepo('C:\\Users\\may\\repo')).toBeNull();
      expect(parseRemoteRepo('C:/Users/may/repo')).toBeNull();
      expect(parseRemoteRepo('/tmp/bare-origin.git')).toBeNull();
      expect(parseRemoteRepo('https://github.com/only-owner')).toBeNull();
      expect(parseRemoteRepo('https://github.com/a/b/c.git')).toBeNull();
      expect(parseRemoteRepo('https://github.com/../secret')).toBeNull();
    });
  });

  describe('redactUrlCredentials', () => {
    it('redacts embedded userinfo from URLs and SCP remotes', () => {
      expect(
        redactUrlCredentials('https://x-access-token:ghs_secret@github.com/org/repo/extra.git')
      ).toBe('https://***@github.com/org/repo/extra.git');
      expect(redactUrlCredentials('https://user@host.example/a/b/c')).toBe(
        'https://***@host.example/a/b/c'
      );
      expect(redactUrlCredentials('user:secret@host.example:a/b/c')).toBe(
        'user:***@host.example:a/b/c'
      );
      expect(redactUrlCredentials('https://github.com/org/repo.git')).toBe(
        'https://github.com/org/repo.git'
      );
    });
  });

  describe('parseOwnerRepo', () => {
    it('accepts valid owner/repo slugs and rejects malformed inputs', () => {
      expect(parseOwnerRepo('org/repo')).toEqual({ owner: 'org', repo: 'repo' });
      expect(() => parseOwnerRepo('org')).toThrow(/Invalid --repo/);
      expect(() => parseOwnerRepo('org/a/b')).toThrow(/Invalid --repo/);
      expect(() => parseOwnerRepo('../repo')).toThrow(/Invalid --repo/);
      expect(() => parseOwnerRepo('org/ repo')).toThrow(/Invalid --repo/);
    });
  });

  describe('parseCliArgs', () => {
    it('parses help and version flags', () => {
      expect(parseCliArgs(['--help'])).toEqual({ kind: 'help' });
      expect(parseCliArgs(['-h'])).toEqual({ kind: 'help' });
      expect(parseCliArgs(['analyze', '--help'])).toEqual({ kind: 'help' });
      expect(parseCliArgs(['--version'])).toEqual({ kind: 'version' });
      expect(parseCliArgs(['-v'])).toEqual({ kind: 'version' });
    });

    it('parses analyze command with all supported options', () => {
      const parsed = parseCliArgs([
        'analyze',
        '--repo', 'org/repo',
        '--token', 'tok_123',
        '--base', 'main,develop',
        '--base', 'release/v1',
        '--base', 'main',
        '--format', 'markdown',
        '--output', 'out/report.md',
        '--cwd', 'some-dir',
        '--stale-threshold', '5',
        '--max-files', '200',
        '--time-budget', '30000',
        '--ignore-hot-files', 'package-lock.json,pnpm-lock.yaml',
        '--ignore-hot-files', 'CHANGELOG.md',
        '--ci',
      ]);

      expect(parsed).toEqual({
        kind: 'analyze',
        options: {
          repo: 'org/repo',
          token: 'tok_123',
          baseRefs: ['main', 'develop', 'release/v1'],
          format: 'markdown',
          output: 'out/report.md',
          cwd: path.resolve('some-dir'),
          staleThreshold: 5,
          maxFilesPerPR: 200,
          timeBudgetMs: 30000,
          ignoreHotFiles: ['package-lock.json', 'pnpm-lock.yaml', 'CHANGELOG.md'],
          ciMode: true,
        },
      });
    });

    it('uses defaults for optional flags', () => {
      const parsed = parseCliArgs(['analyze']);
      expect(parsed.kind).toBe('analyze');
      if (parsed.kind === 'analyze') {
        expect(parsed.options.format).toBe('console');
        expect(parsed.options.baseRefs).toEqual([]);
        expect(parsed.options.ignoreHotFiles).toEqual([]);
        expect(parsed.options.ciMode).toBe(false);
        expect(parsed.options.cwd).toBe(path.resolve(process.cwd()));
      }
    });

    it('rejects missing/unknown commands, unknown flags, and invalid option values', () => {
      expect(() => parseCliArgs([])).toThrow(/Missing command/);
      expect(() => parseCliArgs(['unknown'])).toThrow(/Unknown command/);
      expect(() => parseCliArgs(['analyze', 'extra'])).toThrow(/Unexpected positional/);
      expect(() => parseCliArgs(['analyze', '--bogus'])).toThrow();
      expect(() => parseCliArgs(['analyze', '--format', 'yaml'])).toThrow(/--format/);
      expect(() => parseCliArgs(['analyze', '--repo', 'invalid'])).toThrow(/Invalid --repo/);
      expect(() => parseCliArgs(['analyze', '--stale-threshold', '-1'])).toThrow(/--stale-threshold/);
      expect(() => parseCliArgs(['analyze', '--max-files', '0'])).toThrow(/--max-files/);
      expect(() => parseCliArgs(['analyze', '--time-budget', 'abc'])).toThrow(/--time-budget/);
    });
  });

  describe('resolveToken', () => {
    it('follows priority: explicit > GITHUB_TOKEN > GH_TOKEN > gh auth token', () => {
      const ghMock = vi.fn(() => 'gh_cli_token');

      expect(
        resolveToken('explicit_tok', { GITHUB_TOKEN: 'env_tok', GH_TOKEN: 'gh_tok' }, ghMock)
      ).toBe('explicit_tok');
      expect(
        resolveToken(undefined, { GITHUB_TOKEN: 'env_tok', GH_TOKEN: 'gh_tok' }, ghMock)
      ).toBe('env_tok');
      expect(resolveToken(undefined, { GH_TOKEN: 'gh_tok' }, ghMock)).toBe('gh_tok');
      expect(resolveToken(undefined, {}, ghMock)).toBe('gh_cli_token');
      expect(() => resolveToken(undefined, {}, () => null)).toThrow(/GitHub token not found/);
    });
  });

  describe('formatReport and main()', () => {
    it('formats reports in console, markdown, and json', () => {
      const report = makeMinimalReport();
      expect(formatReport(report, 'console')).toContain('org/repo');
      expect(formatReport(report, 'markdown')).toContain('org/repo');
      expect(JSON.parse(formatReport(report, 'json'))).toEqual(report);
    });

    it('writes help and version to stdout via main()', async () => {
      const writeSpy = vi.spyOn(process.stdout, 'write').mockReturnValue(true);

      await main(['--help']);
      expect(writeSpy).toHaveBeenLastCalledWith(`${formatHelp()}\n`);

      await main(['--version']);
      const versionCall = String(writeSpy.mock.calls.at(-1)?.[0]).trim();
      expect(versionCall).toMatch(/^\d+\.\d+\.\d+/);
    });
  });
});
