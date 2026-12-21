import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { GitFixture } from './helpers/git-fixture.js';
import { GitSandbox } from '../src/core/git-sandbox.js';
import { GitExecutionMode, GitRunner } from '../src/core/git-runner.js';
import { TriageAnalyzer } from '../src/core/analyzer.js';
import { PullRequestRef } from '../src/types.js';

describe('Asymmetric Rename Cross-Conflict (Test 2 from RFC v3.0)', () => {
  let fixture: GitFixture;
  let sandbox: GitSandbox;
  let runner: GitRunner;
  let supportedModes: GitExecutionMode[] = ['commit-tree-fallback-2.40+'];

  beforeEach(async () => {
    fixture = new GitFixture();
    sandbox = new GitSandbox({ repoDir: fixture.dir });
    runner = new GitRunner(fixture.dir, sandbox);
    const version = await runner.getVersion();
    supportedModes =
      version.mode === 'native-trees-2.45+'
        ? ['native-trees-2.45+', 'commit-tree-fallback-2.40+']
        : ['commit-tree-fallback-2.40+'];
  });

  afterEach(() => {
    sandbox.dispose();
    fixture.dispose();
  });

  it('detects cross-conflict when PR_A edits old.ts before main renames old.ts -> new.ts and PR_B edits new.ts', async () => {
    const upstreamRepo = 'carlos/pr-triage';

    const initialLines = Array.from({ length: 20 }, (_, i) => `export const line${i + 1} = ${i + 1};`).join('\n') + '\n';
    fixture.commitFile('old.ts', initialLines, 'initial old.ts');
    const oldMainSha = fixture.getRevParse('main');

    // PR_A branches off old main and edits line 2 of old.ts
    fixture.createBranch('pr-a', 'main');
    fixture.checkout('pr-a');
    fixture.commitFile(
      'old.ts',
      initialLines.replace('export const line2 = 2;', 'export const line2 = 200; // PR A'),
      'PR A edits line 2 in old.ts'
    );
    const prASha = fixture.getRevParse('pr-a');

    // main renames old.ts -> new.ts and moves forward
    fixture.checkout('main');
    fixture.renameFile('old.ts', 'new.ts', 'rename old.ts to new.ts');
    fixture.commitFile('CHANGELOG.md', 'renamed old.ts to new.ts\n', 'advance main');
    const currentMainSha = fixture.getRevParse('main');

    // PR_B branches off current main and edits the same line 2 of new.ts
    fixture.createBranch('pr-b', 'main');
    fixture.checkout('pr-b');
    fixture.commitFile(
      'new.ts',
      initialLines.replace('export const line2 = 2;', 'export const line2 = 999; // PR B'),
      'PR B edits line 2 in new.ts'
    );
    const prBSha = fixture.getRevParse('pr-b');

    fixture.checkout('main');

    const prs: PullRequestRef[] = [
      {
        number: 1,
        title: 'Edit old.ts off older main',
        author: 'alice',
        headRepo: upstreamRepo,
        headRefName: 'pr-a',
        headSha: prASha,
        baseRefName: 'main',
        baseSha: oldMainSha,
        draft: false,
        updatedAt: '2026-10-14T00:00:00Z',
      },
      {
        number: 2,
        title: 'Edit new.ts off current main',
        author: 'bob',
        headRepo: upstreamRepo,
        headRefName: 'pr-b',
        headSha: prBSha,
        baseRefName: 'main',
        baseSha: currentMainSha,
        draft: false,
        updatedAt: '2026-10-14T00:01:00Z',
      },
    ];

    const initialConfig = fixture.readConfigFile();
    const initialObjects = fixture.countLooseObjects();

    for (const mode of supportedModes) {
      const analyzer = new TriageAnalyzer(runner, sandbox, {
        upstreamRepo,
        executionMode: mode,
      });
      const report = await analyzer.analyzeBase('main', prs);

      const diagA = report.diagnostics.find((d) => d.prNumber === 1)!;
      const diagB = report.diagnostics.find((d) => d.prNumber === 2)!;
      expect(diagA.baseEvaluation.status).toBe('clean');
      expect(diagB.baseEvaluation.status).toBe('clean');

      const pair = report.pairMatrix.find((p) => p.prA === 1 && p.prB === 2)!;
      expect(pair.status.state).toBe('evaluated');
      if (pair.status.state === 'evaluated') {
        expect(pair.status.evaluation.status).toBe('conflict');
        if (pair.status.evaluation.status === 'conflict') {
          expect(pair.status.evaluation.conflicts.length).toBeGreaterThan(0);
          expect(pair.status.evaluation.conflicts.some((c) => c.category === 'content')).toBe(true);
          expect(pair.status.evaluation.conflicts.some((c) => c.paths.includes('new.ts'))).toBe(true);
        }
      }

      // Must be split into two separate merge trains
      expect(report.mergeTrains.length).toBe(2);
    }

    expect(fixture.readConfigFile()).toBe(initialConfig);
    expect(fixture.countLooseObjects()).toBe(initialObjects);
  });

  it('merges cleanly when asymmetric rename edits target disjoint lines', async () => {
    const upstreamRepo = 'carlos/pr-triage';

    const initialLines = Array.from({ length: 20 }, (_, i) => `export const line${i + 1} = ${i + 1};`).join('\n') + '\n';
    fixture.commitFile('old.ts', initialLines, 'initial old.ts');
    const oldMainSha = fixture.getRevParse('main');

    fixture.createBranch('pr-a', 'main');
    fixture.checkout('pr-a');
    fixture.commitFile(
      'old.ts',
      initialLines.replace('export const line2 = 2;', 'export const line2 = 200;'),
      'PR A edits line 2'
    );
    const prASha = fixture.getRevParse('pr-a');

    fixture.checkout('main');
    fixture.renameFile('old.ts', 'new.ts', 'rename old.ts to new.ts');
    const currentMainSha = fixture.getRevParse('main');

    fixture.createBranch('pr-b', 'main');
    fixture.checkout('pr-b');
    fixture.commitFile(
      'new.ts',
      initialLines.replace('export const line19 = 19;', 'export const line19 = 1900;'),
      'PR B edits line 19'
    );
    const prBSha = fixture.getRevParse('pr-b');

    fixture.checkout('main');

    const prs: PullRequestRef[] = [
      {
        number: 1,
        title: 'Edit line 2 of old.ts',
        author: 'alice',
        headRepo: upstreamRepo,
        headRefName: 'pr-a',
        headSha: prASha,
        baseRefName: 'main',
        baseSha: oldMainSha,
        draft: false,
        updatedAt: '2026-10-14T00:00:00Z',
      },
      {
        number: 2,
        title: 'Edit line 19 of new.ts',
        author: 'bob',
        headRepo: upstreamRepo,
        headRefName: 'pr-b',
        headSha: prBSha,
        baseRefName: 'main',
        baseSha: currentMainSha,
        draft: false,
        updatedAt: '2026-10-14T00:01:00Z',
      },
    ];

    for (const mode of supportedModes) {
      const analyzer = new TriageAnalyzer(runner, sandbox, {
        upstreamRepo,
        executionMode: mode,
      });
      const report = await analyzer.analyzeBase('main', prs);

      const pair = report.pairMatrix.find((p) => p.prA === 1 && p.prB === 2)!;
      expect(pair.status.state).toBe('evaluated');
      if (pair.status.state === 'evaluated') {
        expect(pair.status.evaluation.status).toBe('clean');
        if (pair.status.evaluation.status === 'clean') {
          const content = await runner.exec(['show', `${pair.status.evaluation.treeOid}:new.ts`]);
          expect(content.exitCode).toBe(0);
          expect(content.stdout).toContain('export const line2 = 200;');
          expect(content.stdout).toContain('export const line19 = 1900;');
        }
      }
      expect(report.mergeTrains.length).toBe(1);
      expect(report.mergeTrains[0].orderedPrNumbers).toEqual([1, 2]);
    }
  });
});
