import type { PRDiagnostics, PullRequestRef } from '../types.js';
import { mapWithConcurrency } from './concurrency.js';
import type { AnalysisContext } from './context.js';

/**
 * Fills the relationships that do not need to merge the PRs with each other.
 *
 * @param commits the commits of each PR that are not in the base, when there was time to read them
 * @param openPrs the open PRs, also those of other base branches: the parent of a stacked PR has another one
 */
export async function linkRelatedPrs(
  context: AnalysisContext,
  diagnostics: PRDiagnostics[],
  commits: Map<number, Set<string>>,
  openPrs: readonly PullRequestRef[]
): Promise<void> {
  // Forks may use the same branch names, but their branches cannot be a base
  const prByBranch = new Map(openPrs.filter((pr) => !pr.isFromFork).map((pr) => [pr.headRefName, pr.prNumber]));
  const prsByTree = new Map<string, number[]>();
  for (const { prNumber, baseEvaluation, isNoOp } of diagnostics) {
    if (baseEvaluation.status !== 'clean' || isNoOp) continue;
    const { treeOid } = baseEvaluation;
    prsByTree.set(treeOid, [...(prsByTree.get(treeOid) ?? []), prNumber]);
  }

  for (const diag of diagnostics) {
    diag.stackedOnPR = prByBranch.get(diag.baseRefName);
    if (diag.baseEvaluation.status !== 'clean') continue;
    const sameTree = prsByTree.get(diag.baseEvaluation.treeOid) ?? [];
    diag.identicalTreePRs = sameTree.filter((n) => n !== diag.prNumber);
  }
  await linkContainedPrs(context, diagnostics, commits);
}

/** Finds the PRs that contain all the commits of another one. */
async function linkContainedPrs(
  { runner, base, budget, skipped, concurrency }: AnalysisContext,
  diagnostics: PRDiagnostics[],
  commits: Map<number, Set<string>>
): Promise<void> {
  // The head of a PR without commits of its own is in the base, so a PR that is behind the base may not have it
  const someIsInBase = diagnostics.some((d) => d.commitsAheadOfBase === 0);

  await mapWithConcurrency(diagnostics, concurrency, async (diag) => {
    const own = commits.get(diag.prNumber);
    if (!own) return;
    let missing = '';
    if (someIsInBase && diag.commitsBehindBase !== 0) {
      const args = ['rev-list', `${diag.headSha}..${base.sha}`];
      const output = await budget.run((timeout) => runner.read(args, { timeout }));
      if (output === undefined) {
        skipped.add('time_budget_exceeded', diag.prNumber);
        return;
      }
      missing = output;
    }
    diag.includesCommitsOfPRs = diagnostics
      .filter((other) => other.headSha !== diag.headSha)
      .filter(({ headSha, commitsAheadOfBase }) =>
        commitsAheadOfBase === 0 ? !missing.includes(headSha) : own.has(headSha)
      )
      .map((other) => other.prNumber)
      .sort((a, b) => a - b);
  });
}
