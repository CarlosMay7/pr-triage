import { describe, expect, it } from 'vitest';
import { TriageAnalyzer } from '../../src/core/analyzer.js';
import { Budget } from '../../src/core/budget.js';
import { GitRunner, type GitExecOptions } from '../../src/core/git-runner.js';
import { GitSandbox } from '../../src/core/git-sandbox.js';
import type { BaseBranchReport, PullRequestRef } from '../../src/types.js';
import { git, Project, trainsOf } from '../helpers/project.js';
import { text } from '../helpers/text.js';

/** Analyses three PRs that can go together, with a clock that jumps to the end when it runs a git command for the nth time. */
async function analyzeUntil(command: string, nth = 1): Promise<BaseBranchReport> {
  using project = new Project({ 'app.ts': text() });
  for (const n of [1, 2, 3]) project.openPr(n, { files: { 'app.ts': text({ [n * 3]: `changed by ${n}` }) } });
  const sha = project.sha('main');
  const base = { refName: 'main', sha, treeOid: git(project.origin, 'rev-parse', `${sha}^{tree}`) };
  const prs = project.pullRequests.map(
    (pr): PullRequestRef => ({ ...pr, title: '', author: null, headRepo: 'acme/shop', draft: false, updatedAt: '' })
  );

  let clock = 0;
  class SlowRunner extends GitRunner {
    public override exec(args: string[], options?: GitExecOptions) {
      if (args[0] === command && --nth === 0) clock = 1_000_000;
      return super.exec(args, options);
    }
  }
  const sandbox = new GitSandbox(project.origin);
  try {
    const analyzer = new TriageAnalyzer(new SlowRunner(sandbox), sandbox, { upstreamRepo: 'acme/shop' });
    return await analyzer.analyzeBase(base, prs, prs, new Budget(60_000, () => clock));
  } finally {
    sandbox.dispose();
  }
}

describe('when the time runs out', () => {
  it.each([
    ['while counting commits', 'rev-list'],
    ['while listing the files of each PR', 'diff-tree'],
    ['before comparing the pairs', 'commit-tree'],
  ])('%s, the report says what is missing', async (_when, command) => {
    const report = await analyzeUntil(command);

    expect(report.partial).toBe(true);
    expect(report.diagnostics.map((d) => d.baseEvaluation.status)).toEqual(['clean', 'clean', 'clean']);
    const skipped = { state: 'skipped', reason: 'time_budget_exceeded' };
    expect(report.pairMatrix.map((pair) => pair.status)).toEqual([skipped, skipped, skipped]);
    expect(report.prunedPairCount).toBe(0);
    expect(report.mergeTrains).toEqual([]);
    expect(report.skippedPRs.map((s) => s.prNumber).sort()).toEqual([1, 2, 3]);
  });

  it('while building the trains, the PRs that were left out are listed', async () => {
    // The first two commits are for the pairs. The third one is #1 in its train.
    const report = await analyzeUntil('commit-tree', 3);

    expect(report.pairMatrix.map((pair) => pair.status)).toMatchObject(Array(3).fill({ evaluation: { status: 'clean' } }));
    expect(trainsOf(report)).toEqual([[1]]);
    expect(report.partial).toBe(true);
    expect(report.skippedPRs).toEqual([2, 3].map((prNumber) => ({ prNumber, reason: 'time_budget_exceeded' })));
  });
});
