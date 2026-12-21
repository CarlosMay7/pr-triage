import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import { GitFixture } from '../helpers/git-fixture.js';
import { GitRunner } from '../../src/core/git-runner.js';
import { GitSandbox } from '../../src/core/git-sandbox.js';
import type { PullRequestRef } from '../../src/types.js';
import {
  buildPrRefspecs,
  cleanupRefs,
  ingestRefs,
  isShallowRepository,
  unshallowRepository,
} from '../../src/github/index.js';

function makePr(number: number, headSha: string, baseSha: string): PullRequestRef {
  return {
    number,
    title: `PR #${number}`,
    author: 'tester',
    headRepo: 'org/repo',
    headRefName: `pr-${number}`,
    headSha,
    baseRefName: 'main',
    baseSha,
    draft: false,
    updatedAt: '2026-12-01T00:00:00Z',
  };
}

function createBareOriginFrom(source: GitFixture): {
  bareDir: string;
  dispose: () => void;
} {
  const bareDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-triage-bare-origin-'));
  execFileSync('git', ['clone', '--bare', source.dir, bareDir], {
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  return {
    bareDir,
    dispose: () => {
      try {
        if (fs.existsSync(bareDir)) {
          fs.rmSync(bareDir, { recursive: true, force: true });
        }
      } catch {
        // Ignore temp cleanup errors on Windows
      }
    },
  };
}

describe('GitHub ref ingester', () => {
  let authorRepo: GitFixture;
  let localRepo: GitFixture;
  let bareOrigin: { bareDir: string; dispose: () => void };

  beforeEach(() => {
    authorRepo = new GitFixture();
    authorRepo.commitFile('README.md', '# hello\n', 'initial commit');
    authorRepo.commitFile('src/a.ts', 'export const a = 1;\n', 'add a.ts');

    // Create open PR #10 and #11, plus a closed historical PR #999
    authorRepo.createBranch('pr-10', 'main');
    authorRepo.checkout('pr-10');
    const pr10Sha = authorRepo.commitFile('src/pr10.ts', 'export const pr10 = true;\n', 'pr 10');

    authorRepo.checkout('main');
    authorRepo.createBranch('pr-11', 'main');
    authorRepo.checkout('pr-11');
    const pr11Sha = authorRepo.commitFile('src/pr11.ts', 'export const pr11 = true;\n', 'pr 11');

    authorRepo.checkout('main');
    authorRepo.createBranch('pr-999-closed', 'main');
    authorRepo.checkout('pr-999-closed');
    authorRepo.commitFile('src/closed.ts', 'export const closed = true;\n', 'closed pr');

    authorRepo.checkout('main');

    bareOrigin = createBareOriginFrom(authorRepo);

    // Promote branch tips to GitHub-style refs/pull/<n>/head on the bare origin
    execFileSync(
      'git',
      ['update-ref', 'refs/pull/10/head', pr10Sha],
      { cwd: bareOrigin.bareDir }
    );
    execFileSync(
      'git',
      ['update-ref', 'refs/pull/11/head', pr11Sha],
      { cwd: bareOrigin.bareDir }
    );
    const closedSha = authorRepo.getRevParse('pr-999-closed');
    execFileSync(
      'git',
      ['update-ref', 'refs/pull/999/head', closedSha],
      { cwd: bareOrigin.bareDir }
    );
    // Remove PR branches from bare origin so only refs/pull/<n>/head carries them
    execFileSync('git', ['branch', '-D', 'pr-10', 'pr-11', 'pr-999-closed'], {
      cwd: bareOrigin.bareDir,
    });

    // Clone only main into localRepo (simulates a developer's normal local clone)
    localRepo = new GitFixture();
    localRepo.git(['remote', 'add', 'origin', bareOrigin.bareDir]);
    localRepo.git(['fetch', 'origin', 'main']);
    localRepo.git(['reset', '--hard', 'origin/main']);
  });

  afterEach(() => {
    localRepo.dispose();
    authorRepo.dispose();
    bareOrigin.dispose();
  });

  it('builds explicit per-PR refspecs without wildcards and deduplicates numbers', () => {
    const refspecs = buildPrRefspecs([{ number: 10 }, { number: 11 }, { number: 10 }]);
    expect(refspecs).toEqual([
      '+refs/pull/10/head:refs/triage/pr/10',
      '+refs/pull/11/head:refs/triage/pr/11',
    ]);
    for (const spec of refspecs) {
      expect(spec).not.toContain('*');
    }
  });

  it('rejects invalid PR numbers and unsafe remote names', async () => {
    expect(() => buildPrRefspecs([{ number: 0 }])).toThrow(/Invalid PR number/);
    expect(() => buildPrRefspecs([{ number: -3 }])).toThrow(/Invalid PR number/);
    expect(() => buildPrRefspecs([{ number: 1.5 }])).toThrow(/Invalid PR number/);

    const runner = new GitRunner(localRepo.dir);
    await expect(
      ingestRefs(runner, [], { remote: '--upload-pack=evil' })
    ).rejects.toThrow(/Invalid git remote/);
    await expect(cleanupRefs(runner, 'refs/heads/')).rejects.toThrow(/refs\/triage\//);
  });

  it('fetches only requested refs/pull/N/head, preserves .git/config and .git/objects, and cleans up refs/triage/*', async () => {
    const mainSha = authorRepo.getRevParse('main');
    const pr10Sha = authorRepo.getRevParse('pr-10');
    const pr11Sha = authorRepo.getRevParse('pr-11');

    const initialConfig = localRepo.readConfigFile();
    const initialObjectCount = localRepo.countLooseObjects();

    const sandbox = new GitSandbox({ repoDir: localRepo.dir });
    const runner = new GitRunner(localRepo.dir, sandbox);

    try {
      const result = await ingestRefs(runner, [
        makePr(10, pr10Sha, mainSha),
        makePr(11, pr11Sha, mainSha),
      ]);

      expect(result.fetchedCount).toBe(2);
      expect(result.mismatches).toEqual([]);
      expect(result.wasShallow).toBe(false);
      expect(result.unshallowed).toBe(false);
      expect(result.refs.get(10)).toBe(pr10Sha);
      expect(result.refs.get(11)).toBe(pr11Sha);

      // Verify only PR #10 and #11 were fetched — NOT closed PR #999
      const triageRefs = localRepo.git(['for-each-ref', '--format=%(refname)', 'refs/triage/']);
      expect(triageRefs.split(/\r?\n/).sort()).toEqual([
        'refs/triage/pr/10',
        'refs/triage/pr/11',
      ]);

      // Verify merge-tree can consume fetched objects from the sandbox
      const mergeCheck = await runner.exec(['merge-tree', '--write-tree', mainSha, 'refs/triage/pr/10']);
      expect(mergeCheck.exitCode).toBe(0);

      // Verify .git/config and .git/objects remain untouched
      expect(localRepo.readConfigFile()).toBe(initialConfig);
      expect(localRepo.readConfigFile()).not.toContain('promisor');
      expect(localRepo.readConfigFile()).not.toContain('partialclonefilter');
      expect(localRepo.countLooseObjects()).toBe(initialObjectCount);
    } finally {
      const deleted = await cleanupRefs(runner);
      expect(deleted).toBe(2);
      sandbox.dispose();
    }

    // Verify cleanup left no refs/triage/* behind and is idempotent even after sandbox.dispose()
    expect(localRepo.git(['for-each-ref', 'refs/triage/'])).toBe('');
    expect(await cleanupRefs(runner)).toBe(0);
    expect(localRepo.readConfigFile()).toBe(initialConfig);
  });

  it('detects force-push mismatch between GraphQL headSha and fetched ref SHA', async () => {
    const mainSha = authorRepo.getRevParse('main');
    const actualPr10Sha = authorRepo.getRevParse('pr-10');
    const staleExpectedSha = '0'.repeat(40);

    const sandbox = new GitSandbox({ repoDir: localRepo.dir });
    const runner = new GitRunner(localRepo.dir, sandbox);

    try {
      const result = await ingestRefs(runner, [
        makePr(10, staleExpectedSha, mainSha),
      ]);

      expect(result.refs.get(10)).toBe(actualPr10Sha);
      expect(result.mismatches).toEqual([
        {
          prNumber: 10,
          refName: 'refs/triage/pr/10',
          expectedSha: staleExpectedSha,
          actualSha: actualPr10Sha,
        },
      ]);
    } finally {
      await cleanupRefs(runner);
      sandbox.dispose();
    }
  });

  it('skips git fetch when prs list is empty', async () => {
    const execSpy = vi.fn<GitRunner['exec']>().mockResolvedValue({
      stdout: 'false\n',
      stderr: '',
      exitCode: 0,
    });
    const fakeRunner = { exec: execSpy } as unknown as GitRunner;

    const result = await ingestRefs(fakeRunner, []);
    expect(result).toEqual({
      fetchedCount: 0,
      refs: new Map(),
      mismatches: [],
      wasShallow: false,
      unshallowed: false,
    });
    expect(execSpy).toHaveBeenCalledTimes(1);
    expect(execSpy).toHaveBeenCalledWith(
      ['rev-parse', '--is-shallow-repository'],
      { useSandbox: false }
    );
  });

  it('detects shallow repo and leaves it untouched in CLI mode', async () => {
    const shallowDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-triage-shallow-'));
    try {
      const fileUrl = `file://${bareOrigin.bareDir.replace(/\\/g, '/')}`;
      execFileSync('git', ['clone', '--depth=1', fileUrl, shallowDir], {
        stdio: ['pipe', 'pipe', 'pipe'],
      });

      const initialConfig = fs.readFileSync(path.join(shallowDir, '.git', 'config'), 'utf8');
      const runner = new GitRunner(shallowDir);

      expect(await isShallowRepository(runner)).toBe(true);

      const mainSha = authorRepo.getRevParse('main');
      const pr10Sha = authorRepo.getRevParse('pr-10');

      const result = await ingestRefs(runner, [makePr(10, pr10Sha, mainSha)], {
        ciMode: false,
      });

      expect(result.wasShallow).toBe(true);
      expect(result.unshallowed).toBe(false);
      expect(await isShallowRepository(runner)).toBe(true);
      expect(fs.readFileSync(path.join(shallowDir, '.git', 'config'), 'utf8')).toBe(initialConfig);

      await cleanupRefs(runner);
    } finally {
      fs.rmSync(shallowDir, { recursive: true, force: true });
    }
  });

  it('unshallows with --filter=blob:none only in CI mode', async () => {
    const execSpy = vi
      .fn<GitRunner['exec']>()
      .mockResolvedValueOnce({ stdout: 'true\n', stderr: '', exitCode: 0 })
      .mockResolvedValueOnce({ stdout: '', stderr: '', exitCode: 0 });
    const fakeRunner = { exec: execSpy } as unknown as GitRunner;

    const result = await ingestRefs(fakeRunner, [], { ciMode: true, remote: 'origin' });
    expect(result.wasShallow).toBe(true);
    expect(result.unshallowed).toBe(true);
    expect(execSpy).toHaveBeenNthCalledWith(
      2,
      ['fetch', '--unshallow', '--filter=blob:none', '--', 'origin'],
      { useSandbox: false }
    );

    const directSpy = vi.fn<GitRunner['exec']>().mockResolvedValueOnce({
      stdout: '',
      stderr: '',
      exitCode: 0,
    });
    await unshallowRepository({ exec: directSpy } as unknown as GitRunner, 'upstream');
    expect(directSpy).toHaveBeenCalledWith(
      ['fetch', '--unshallow', '--filter=blob:none', '--', 'upstream'],
      { useSandbox: false }
    );
  });
});
