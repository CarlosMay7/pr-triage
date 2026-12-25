import type { PRDiagnostics, PullRequestRef } from '../types.js';
import type { Budget } from './budget.js';
import { mapWithConcurrency } from './concurrency.js';
import type { GitRunner } from './git-runner.js';

const MAX_COMMITS_TO_LIST = 5000;

export interface RelationshipInput {
  /** The PRs of one base branch. Their relationships are written here. */
  diagnostics: PRDiagnostics[];
  /** Every open PR: the parent of a stacked PR targets another base branch. */
  openPrs: readonly PullRequestRef[];
  baseSha: string;
  upstreamRepo: string;
  concurrency: number;
}

/** Fills stackedOnPR, identicalTreePRs and includesCommitsOfPRs. */
export async function linkRelatedPrs(runner: GitRunner, budget: Budget, input: RelationshipInput): Promise<void> {
  const { diagnostics, openPrs, upstreamRepo } = input;

  // Forks may use the same branch names, so only branches of the repository itself can be a base
  const isUpstream = (pr: PullRequestRef) => pr.headRepo.toLowerCase() === upstreamRepo.toLowerCase();
  const prByBranch = new Map(openPrs.filter(isUpstream).map((pr) => [pr.headRefName, pr.number]));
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

  await linkAncestry(runner, budget, input);
}

/**
 * Finds the PRs that contain all commits of another one. `rev-list base..head` is read at most once per PR,
 * so comparing a pair is a lookup; `merge-base --is-ancestor` is only used when that is not enough.
 */
async function linkAncestry(
  runner: GitRunner,
  budget: Budget,
  { diagnostics, baseSha, concurrency }: RelationshipInput
): Promise<void> {
  const clean = diagnostics.filter((d) => d.baseEvaluation.status === 'clean');
  const minAhead = Math.min(...clean.map((d) => d.commitsAheadOfBase || Number.POSITIVE_INFINITY));

  const commits = new Map<PRDiagnostics, Set<string>>();
  await mapWithConcurrency(clean, concurrency, async (diag) => {
    const ahead = diag.commitsAheadOfBase;
    if (ahead === null || ahead <= minAhead || ahead > MAX_COMMITS_TO_LIST) return;
    const res = await budget.run((timeout) => runner.exec(['rev-list', `${baseSha}..${diag.headSha}`], { timeout }));
    if (res?.exitCode === 0) commits.set(diag, new Set(res.stdout.split('\n').filter(Boolean)));
  });

  /** Undefined when git has to be asked. */
  const includes = (descendant: PRDiagnostics, ancestor: PRDiagnostics): boolean | undefined => {
    const [aheadDescendant, aheadAncestor] = [descendant.commitsAheadOfBase, ancestor.commitsAheadOfBase];
    if (aheadDescendant === null || aheadAncestor === null) return undefined;
    if (aheadAncestor > 0) {
      return aheadDescendant > aheadAncestor ? commits.get(descendant)?.has(ancestor.headSha) : false;
    }
    return ancestor.headSha === baseSha ? descendant.commitsBehindBase === 0 : undefined;
  };

  const pairs = clean.flatMap((descendant) =>
    clean.filter((ancestor) => ancestor.headSha !== descendant.headSha).map((ancestor) => ({ descendant, ancestor }))
  );
  await mapWithConcurrency(pairs, concurrency, async ({ descendant, ancestor }) => {
    let isIncluded = includes(descendant, ancestor);
    if (isIncluded === undefined) {
      const args = ['merge-base', '--is-ancestor', ancestor.headSha, descendant.headSha];
      const res = await budget.run((timeout) => runner.exec(args, { timeout }));
      isIncluded = res?.exitCode === 0;
    }
    if (isIncluded) descendant.includesCommitsOfPRs.push(ancestor.prNumber);
  });
  for (const { includesCommitsOfPRs } of clean) includesCommitsOfPRs.sort((a, b) => a - b);
}
