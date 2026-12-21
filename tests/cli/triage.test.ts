import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import { GitFixture } from '../helpers/git-fixture.js';
import { runTriage } from '../../src/index.js';
import type { RefMismatch } from '../../src/github/index.js';

function createBareOriginFrom(source: GitFixture): {
  bareDir: string;
  dispose: () => void;
} {
  const bareDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-triage-e2e-origin-'));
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

function listPackFiles(repoDir: string): string[] {
  const packDir = path.join(repoDir, '.git', 'objects', 'pack');
  if (!fs.existsSync(packDir)) return [];
  return fs.readdirSync(packDir).sort();
}

function makeGraphQLResponse(nodes: Array<Record<string, unknown>>): Response {
  return new Response(
    JSON.stringify({
      data: {
        repository: {
          pullRequests: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes,
          },
        },
      },
    }),
    {
      status: 200,
      statusText: 'OK',
      headers: { 'Content-Type': 'application/json' },
    }
  );
}

describe('runTriage end-to-end (offline with GitFixture + bare origin)', () => {
  let authorRepo: GitFixture;
  let localRepo: GitFixture;
  let bareOrigin: { bareDir: string; dispose: () => void };
  let mainSha: string;
  let prShas: Record<number, string>;

  beforeAll(() => {
    authorRepo = new GitFixture();
    authorRepo.commitFile('src/shared.ts', 'export const value = 0;\n', 'initial shared');
    mainSha = authorRepo.commitFile('README.md', '# project\n', 'add readme');

    // PR #1: clean disjoint file
    authorRepo.createBranch('pr-1', 'main');
    authorRepo.checkout('pr-1');
    const pr1Sha = authorRepo.commitFile('src/alpha.ts', 'export const alpha = 1;\n', 'add alpha');

    // PR #2: modifies src/shared.ts line 1 (cross-conflicts with PR #3)
    authorRepo.checkout('main');
    authorRepo.createBranch('pr-2', 'main');
    authorRepo.checkout('pr-2');
    const pr2Sha = authorRepo.commitFile('src/shared.ts', 'export const value = 2;\n', 'set value 2');

    // PR #3: modifies src/shared.ts line 1 (cross-conflicts with PR #2)
    authorRepo.checkout('main');
    authorRepo.createBranch('pr-3', 'main');
    authorRepo.checkout('pr-3');
    const pr3Sha = authorRepo.commitFile('src/shared.ts', 'export const value = 3;\n', 'set value 3');

    // PR #4: no-op (empty commit on top of main, tree identical to main)
    authorRepo.checkout('main');
    authorRepo.createBranch('pr-4', 'main');
    authorRepo.checkout('pr-4');
    authorRepo.git(['commit', '--allow-empty', '-m', 'empty noop commit']);
    const pr4Sha = authorRepo.getRevParse('HEAD');

    // PR #5: clean disjoint file (will simulate a force-push mismatch in GraphQL metadata)
    authorRepo.checkout('main');
    authorRepo.createBranch('pr-5', 'main');
    authorRepo.checkout('pr-5');
    const pr5Sha = authorRepo.commitFile('src/beta.ts', 'export const beta = 5;\n', 'add beta');

    // PR #6: touches 3 files (used to test mega_pr attribution with maxFilesPerPR: 2)
    authorRepo.checkout('main');
    authorRepo.createBranch('pr-6', 'main');
    authorRepo.checkout('pr-6');
    authorRepo.commitFile('src/m1.ts', 'export const m1 = 1;\n', 'm1');
    authorRepo.commitFile('src/m2.ts', 'export const m2 = 2;\n', 'm2');
    const pr6Sha = authorRepo.commitFile('src/m3.ts', 'export const m3 = 3;\n', 'm3');

    authorRepo.checkout('main');
    prShas = { 1: pr1Sha, 2: pr2Sha, 3: pr3Sha, 4: pr4Sha, 5: pr5Sha, 6: pr6Sha };

    bareOrigin = createBareOriginFrom(authorRepo);
    for (const [num, sha] of Object.entries(prShas)) {
      execFileSync('git', ['update-ref', `refs/pull/${num}/head`, sha], {
        cwd: bareOrigin.bareDir,
      });
    }
    execFileSync('git', ['branch', '-D', 'pr-1', 'pr-2', 'pr-3', 'pr-4', 'pr-5', 'pr-6'], {
      cwd: bareOrigin.bareDir,
    });
  }, 30_000);

  afterAll(() => {
    authorRepo.dispose();
    bareOrigin.dispose();
  });

  beforeEach(() => {
    // Local developer clone tracking only main
    localRepo = new GitFixture();
    localRepo.git(['remote', 'add', 'origin', bareOrigin.bareDir]);
    localRepo.git(['fetch', 'origin', 'main']);
    localRepo.git(['reset', '--hard', 'origin/main']);
    localRepo.git(['branch', '--set-upstream-to=origin/main', 'main']);
  }, 30_000);

  afterEach(() => {
    localRepo.dispose();
  });

  it('produces full TriageReport with cross-conflicts, no-op, force-push update, merge trains, and clean sandbox', async () => {
    const staleSha = '0'.repeat(40);
    const mismatchesSeen: RefMismatch[] = [];

    const mockFetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(
      makeGraphQLResponse([
        {
          number: 1,
          title: 'feat: alpha',
          author: { login: 'alice' },
          headRepository: { nameWithOwner: 'org/repo' },
          headRefName: 'pr-1',
          headRefOid: prShas[1],
          baseRefName: 'main',
          baseRefOid: mainSha,
          isDraft: false,
          updatedAt: '2026-12-21T00:00:00Z',
        },
        {
          number: 2,
          title: 'feat: value 2',
          author: { login: 'bob' },
          headRepository: { nameWithOwner: 'org/repo' },
          headRefName: 'pr-2',
          headRefOid: prShas[2],
          baseRefName: 'main',
          baseRefOid: mainSha,
          isDraft: false,
          updatedAt: '2026-12-21T00:00:00Z',
        },
        {
          number: 3,
          title: 'feat: value 3',
          author: { login: 'carol' },
          headRepository: { nameWithOwner: 'org/repo' },
          headRefName: 'pr-3',
          headRefOid: prShas[3],
          baseRefName: 'main',
          baseRefOid: mainSha,
          isDraft: false,
          updatedAt: '2026-12-21T00:00:00Z',
        },
        {
          number: 4,
          title: 'chore: noop',
          author: null,
          headRepository: { nameWithOwner: 'org/repo' },
          headRefName: 'pr-4',
          headRefOid: prShas[4],
          baseRefName: 'main',
          baseRefOid: mainSha,
          isDraft: true,
          updatedAt: '2026-12-21T00:00:00Z',
        },
        {
          number: 5,
          title: 'feat: beta (force-pushed)',
          author: { login: 'dave' },
          headRepository: { nameWithOwner: 'org/repo' },
          headRefName: 'pr-5',
          headRefOid: staleSha,
          baseRefName: 'main',
          baseRefOid: mainSha,
          isDraft: false,
          updatedAt: '2026-12-21T00:00:00Z',
        },
      ])
    );

    const initialConfig = localRepo.readConfigFile();
    const initialObjects = localRepo.countLooseObjects();
    const initialPacks = listPackFiles(localRepo.dir);

    const report = await runTriage({
      owner: 'org',
      repo: 'repo',
      token: 'tok_offline',
      repoDir: localRepo.dir,
      fetch: mockFetch,
      onRefMismatches: (m) => mismatchesSeen.push(...m),
    });

    expect(report.repo).toBe('org/repo');
    expect(report.toolVersion).toMatch(/^\d+\.\d+\.\d+/);
    expect(report.gitVersion).toMatch(/git version/i);
    expect(['native-trees-2.45+', 'commit-tree-fallback-2.40+']).toContain(
      report.gitExecutionMode
    );
    expect(report.effectiveGitConfig).toEqual({
      'gc.auto': '0',
      'merge.directoryRenames': 'conflict',
      'core.quotePath': 'false',
    });
    expect(report.partial).toBe(false);
    expect(report.skippedPRs).toEqual([]);

    const mainReport = report.reportsByBase['main'];
    expect(mainReport).toBeDefined();
    expect(mainReport.baseSha).toBe(mainSha);
    expect(mainReport.diagnostics).toHaveLength(5);

    const diagByPr = new Map(mainReport.diagnostics.map((d) => [d.prNumber, d]));
    expect(diagByPr.get(4)?.isNoOp).toBe(true);
    expect(diagByPr.get(4)?.author).toBeNull();
    expect(diagByPr.get(5)?.headSha).toBe(prShas[5]);
    expect(mismatchesSeen).toEqual([
      {
        prNumber: 5,
        refName: 'refs/triage/pr/5',
        expectedSha: staleSha,
        actualSha: prShas[5],
      },
    ]);

    // Verify PR #2 vs PR #3 cross-conflict
    const pair23 = mainReport.pairMatrix.find(
      (p) => (p.prA === 2 && p.prB === 3) || (p.prA === 3 && p.prB === 2)
    );
    expect(pair23?.status.state).toBe('evaluated');
    if (pair23?.status.state === 'evaluated') {
      expect(pair23.status.evaluation.status).toBe('conflict');
    }

    // Verify merge trains separate conflicting PR #2 and #3 and exclude no-op PR #4
    expect(mainReport.mergeTrains.length).toBeGreaterThanOrEqual(2);
    const allGroupedPrs = mainReport.mergeTrains.flatMap((t) => t.orderedPrNumbers);
    expect(allGroupedPrs).not.toContain(4);
    expect(allGroupedPrs.sort((a, b) => a - b)).toEqual([1, 2, 3, 5]);
    for (const train of mainReport.mergeTrains) {
      expect(train.orderedPrNumbers.includes(2) && train.orderedPrNumbers.includes(3)).toBe(false);
    }

    // Verify full repo isolation and cleanup
    expect(localRepo.readConfigFile()).toBe(initialConfig);
    expect(localRepo.countLooseObjects()).toBe(initialObjects);
    expect(listPackFiles(localRepo.dir)).toEqual(initialPacks);
    expect(localRepo.git(['for-each-ref', 'refs/triage/'])).toBe('');
  });

  it('resolves origin/<base> on a detached HEAD checkout without local branch ref', async () => {
    localRepo.git(['checkout', '--detach', 'HEAD']);
    localRepo.git(['branch', '-D', 'main']);

    const mockFetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(
      makeGraphQLResponse([
        {
          number: 1,
          title: 'feat: alpha',
          author: { login: 'alice' },
          headRepository: { nameWithOwner: 'org/repo' },
          headRefName: 'pr-1',
          headRefOid: prShas[1],
          baseRefName: 'main',
          baseRefOid: mainSha,
          isDraft: false,
          updatedAt: '2026-12-21T00:00:00Z',
        },
      ])
    );

    const report = await runTriage({
      owner: 'org',
      repo: 'repo',
      token: 'tok_offline',
      repoDir: localRepo.dir,
      fetch: mockFetch,
    });

    expect(report.reportsByBase['main']).toBeDefined();
    expect(report.reportsByBase['main'].baseRefName).toBe('main');
    expect(report.reportsByBase['main'].baseSha).toBe(mainSha);
    expect(report.reportsByBase['main'].mergeTrains.length).toBeGreaterThan(0);
    for (const train of report.reportsByBase['main'].mergeTrains) {
      expect(train.baseRefName).toBe('main');
    }
    expect(localRepo.git(['for-each-ref', 'refs/triage/'])).toBe('');
  });

  it('attributes skipped mega_pr only to the PR exceeding maxFilesPerPR', async () => {
    const mockFetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(
      makeGraphQLResponse([
        {
          number: 1,
          title: 'feat: alpha',
          author: { login: 'alice' },
          headRepository: { nameWithOwner: 'org/repo' },
          headRefName: 'pr-1',
          headRefOid: prShas[1],
          baseRefName: 'main',
          baseRefOid: mainSha,
          isDraft: false,
          updatedAt: '2026-12-21T00:00:00Z',
        },
        {
          number: 5,
          title: 'feat: beta',
          author: { login: 'dave' },
          headRepository: { nameWithOwner: 'org/repo' },
          headRefName: 'pr-5',
          headRefOid: prShas[5],
          baseRefName: 'main',
          baseRefOid: mainSha,
          isDraft: false,
          updatedAt: '2026-12-21T00:00:00Z',
        },
        {
          number: 6,
          title: 'feat: mega',
          author: { login: 'eve' },
          headRepository: { nameWithOwner: 'org/repo' },
          headRefName: 'pr-6',
          headRefOid: prShas[6],
          baseRefName: 'main',
          baseRefOid: mainSha,
          isDraft: false,
          updatedAt: '2026-12-21T00:00:00Z',
        },
      ])
    );

    const report = await runTriage({
      owner: 'org',
      repo: 'repo',
      token: 'tok_offline',
      repoDir: localRepo.dir,
      maxFilesPerPR: 2,
      fetch: mockFetch,
    });

    expect(report.partial).toBe(false);
    expect(report.skippedPRs).toEqual([{ prNumber: 6, reason: 'mega_pr' }]);
    expect(localRepo.git(['for-each-ref', 'refs/triage/'])).toBe('');
  });

  it('rejects flag-like baseRefName before invoking git rev-parse', async () => {
    const mockFetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(
      makeGraphQLResponse([
        {
          number: 1,
          title: 'feat: bad base',
          author: { login: 'alice' },
          headRepository: { nameWithOwner: 'org/repo' },
          headRefName: 'pr-1',
          headRefOid: prShas[1],
          baseRefName: '--verify',
          baseRefOid: mainSha,
          isDraft: false,
          updatedAt: '2026-12-21T00:00:00Z',
        },
      ])
    );

    await expect(
      runTriage({
        owner: 'org',
        repo: 'repo',
        token: 'tok_offline',
        repoDir: localRepo.dir,
        fetch: mockFetch,
      })
    ).rejects.toThrow(/Invalid git ref/);

    expect(localRepo.git(['for-each-ref', 'refs/triage/'])).toBe('');
  });

  it('cleans up refs/triage/* and preserves repo state when GraphQL fails', async () => {
    const mockFetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(new Response('Server error', { status: 500, statusText: 'Internal Server Error' }));

    const initialConfig = localRepo.readConfigFile();
    const initialObjects = localRepo.countLooseObjects();

    await expect(
      runTriage({
        owner: 'org',
        repo: 'repo',
        token: 'tok_offline',
        repoDir: localRepo.dir,
        fetch: mockFetch,
      })
    ).rejects.toThrow(/500 Internal Server Error/);

    expect(localRepo.readConfigFile()).toBe(initialConfig);
    expect(localRepo.countLooseObjects()).toBe(initialObjects);
    expect(localRepo.git(['for-each-ref', 'refs/triage/'])).toBe('');
  });
});
