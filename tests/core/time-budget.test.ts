import { describe, expect, it } from 'vitest';
import { analyzeBase } from '../../src/core/analyzer.js';
import { Budget } from '../../src/core/budget.js';
import { GitRunner, type GitExecOptions } from '../../src/core/git-runner.js';
import { GitSandbox } from '../../src/core/git-sandbox.js';
import type { BaseBranchReport, PullRequestRef } from '../../src/types.js';
import { git, pairResults, Project, trainsOf } from '../helpers/project.js';
import { text } from '../helpers/text.js';

/**
 * Analyses three PRs that can go together, and another one that conflicts with the base, with a clock that jumps to
 * the end when it runs a git command for the nth time.
 */
async function analyzeUntil(command: string, nth = 1, isDraft = false): Promise<BaseBranchReport> {
  using project = new Project({ 'app.ts': text(), 'config.ts': text() });
  const old = project.sha('main');
  project.commit('main', { files: { 'config.ts': text({ 5: 'main' }) } });
  for (const n of [1, 2, 3]) project.openPr(n, { files: { 'app.ts': text({ [n * 3]: `changed by ${n}` }) } });
  project.openPr(4, { parents: [old], files: { 'config.ts': text({ 5: 'four' }) } });
  const sha = project.sha('main');
  const base = { refName: 'main', sha, treeOid: git(project.origin, 'rev-parse', `${sha}^{tree}`) };
  const prs = project.pullRequests.map(({ number, headSha, headRefName, baseRefName }): PullRequestRef => {
    return { prNumber: number, title: '', author: null, headSha, headRefName, baseRefName, isDraft, isFromFork: false };
  });

  let clock = 0;
  const unlimited: string[] = [];
  class SlowRunner extends GitRunner {
    public override exec(args: string[], options?: GitExecOptions) {
      if (clock > 0 || !Number.isFinite(options?.timeout)) unlimited.push(args[0]);
      if (args[0] === command && --nth === 0) clock = 1_000_000;
      return super.exec(args, options);
    }
  }
  const sandbox = new GitSandbox(project.origin);
  try {
    const tools = { runner: new SlowRunner(sandbox), sandbox, budget: new Budget(60_000, () => clock) };
    const report = await analyzeBase(tools, base, prs, prs, {});
    expect(unlimited, 'commands that start after the end, or without a time limit').toEqual([]);
    return report;
  } finally {
    sandbox.dispose();
  }
}

it('each phase only has a part of the time that is left', () => {
  let clock = 0;
  const budget = new Budget(1000, () => clock);
  expect(budget.phaseDeadline(0.5)).toBe(500);
  clock = 600;
  expect(budget.phaseDeadline(0.5)).toBe(800);
});

describe('when the time runs out', () => {
  it.each([
    ['while counting commits', 'rev-list', [1, 2, 3, 4]],
    ['while listing the files of each PR', 'diff-tree', [1, 2, 3]],
    ['before comparing the pairs', 'commit-tree', [1, 2, 3]],
  ])('%s, the report says what is missing', async (_when, command, incomplete) => {
    const report = await analyzeUntil(command, 1, true); // drafts, because the trains would also list them

    expect(report.partial).toBe(true);
    expect(report.diagnostics.map((d) => d.baseEvaluation.status)).toEqual(['clean', 'clean', 'clean', 'conflict']);
    expect(report.pairMatrix).toEqual([]);
    expect(report.prunedPairCount).toBe(0);
    expect(report.mergeTrains).toEqual([]);
    expect(report.skippedPRs.map((s) => s.prNumber).sort()).toEqual(incomplete);
  });

  it('while building the trains, the PRs that were left out are listed', async () => {
    // The first three commits are for the pairs. The fourth one is #1 in its train.
    const report = await analyzeUntil('commit-tree', 4);

    expect(pairResults(report)).toEqual({ '1-2': 'clean', '1-3': 'clean', '2-3': 'clean' });
    expect(trainsOf(report)).toEqual([[1]]);
    expect(report.partial).toBe(true);
    expect(report.skippedPRs).toEqual([2, 3].map((prNumber) => ({ prNumber, reason: 'time_budget_exceeded' })));
  });
});
