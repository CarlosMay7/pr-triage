import type { PRDiagnostics, PullRequestRef } from '../types.js';

/**
 * Fills the relationships that do not need to merge the PRs with each other.
 *
 * @param commits the commits of each PR that are not in the base, when there was time to read them
 * @param openPrs the open PRs, also those of other base branches: the parent of a stacked PR has another one
 */
export function linkRelatedPrs(
  diagnostics: PRDiagnostics[],
  commits: Map<number, Set<string>>,
  openPrs: readonly PullRequestRef[]
): void {
  // Forks may use the same branch names, but their branches cannot be a base
  const possibleParents = openPrs.filter((pr) => !pr.isFromFork).sort((a, b) => a.prNumber - b.prNumber);
  // The PRs arrive in the order of their last update, and the labels should not depend on it
  const sorted = diagnostics.toSorted((a, b) => a.prNumber - b.prNumber);
  const prsByTree = new Map<string, number[]>();
  for (const { prNumber, baseEvaluation, isNoOp } of sorted) {
    if (baseEvaluation.status !== 'clean' || isNoOp) continue;
    const { treeOid } = baseEvaluation;
    prsByTree.set(treeOid, [...(prsByTree.get(treeOid) ?? []), prNumber]);
  }

  for (const diag of diagnostics) {
    diag.stackedOnPR = possibleParents.find((pr) => pr.headRefName === diag.baseRefName)?.prNumber;

    const own = commits.get(diag.prNumber);
    diag.includesCommitsOfPRs = sorted
      .filter(({ headSha }) => headSha !== diag.headSha && own?.has(headSha))
      .map(({ prNumber }) => prNumber);

    if (diag.baseEvaluation.status !== 'clean') continue;
    const sameTree = prsByTree.get(diag.baseEvaluation.treeOid) ?? [];
    diag.identicalTreePRs = sameTree.filter((n) => n !== diag.prNumber);
  }
}
