import type { BaseBranchReport, MergeMethod, PRDiagnostics, PullRequestRef } from '../types.js';
import { BatchMergeCoordinator, getDefaultConcurrency } from './batch-merge.js';
import type { Budget } from './budget.js';
import { mapWithConcurrency } from './concurrency.js';
import { SkippedPrs, type AnalysisContext, type BaseBranch } from './context.js';
import { isInconclusive } from './evaluation.js';
import type { GitRunner } from './git-runner.js';
import type { GitSandbox } from './git-sandbox.js';
import { compileHotFiles } from './hot-files.js';
import { comparePairs, type LandablePr } from './pairs.js';
import { buildPathProfile } from './pruner.js';
import { linkRelatedPrs } from './relationships.js';
import { groupIntoTrains } from './train-grouper.js';

export const DEFAULT_STALE_THRESHOLD = 10;
export const DEFAULT_MAX_FILES_PER_PR = 500;

export interface AnalysisOptions {
  mergeMethod?: MergeMethod;
  /** Commits behind the base before a PR is marked stale. */
  staleThreshold?: number;
  /** PRs that change more files are not compared with the others. */
  maxFilesPerPR?: number;
  /** Globs of files whose conflicts are listed apart (lockfiles, changelogs). */
  ignoreHotFiles?: string[];
}

/**
 * Analyses the PRs that target one base branch: each one alone, then the pairs that could interact, and
 * finally the trains.
 *
 * @param openPrs the open PRs, also those of other base branches
 */
export async function analyzeBase(
  { runner, sandbox, budget }: { runner: GitRunner; sandbox: GitSandbox; budget: Budget },
  base: BaseBranch,
  prs: PullRequestRef[],
  openPrs: readonly PullRequestRef[],
  options: AnalysisOptions
): Promise<BaseBranchReport> {
  const {
    mergeMethod = 'merge',
    staleThreshold = DEFAULT_STALE_THRESHOLD,
    maxFilesPerPR = DEFAULT_MAX_FILES_PER_PR,
    ignoreHotFiles = [],
  } = options;
  const concurrency = getDefaultConcurrency();
  const coordinator = new BatchMergeCoordinator({ sandbox, concurrency, now: budget.now });
  const skipped = new SkippedPrs();
  const context: AnalysisContext = { base, mergeMethod, runner, coordinator, concurrency, budget, skipped };

  const { diagnostics, commits } = await diagnose(context, prs, staleThreshold);
  linkRelatedPrs(diagnostics, commits, openPrs);

  const landable = await readProfiles(context, diagnostics, commits);
  const isHotFile = compileHotFiles(ignoreHotFiles);
  const { pairs, prunedPairCount } = await comparePairs(context, landable, { maxFilesPerPR, isHotFile });

  const readyToLand = landable.filter(({ diag }) => !diag.isDraft); // GitHub does not merge drafts
  const mergeTrains = await groupIntoTrains(context, readyToLand, pairs);

  return {
    baseRefName: base.refName,
    baseSha: base.sha,
    baseTreeOid: base.treeOid,
    diagnostics,
    pairMatrix: pairs,
    prunedPairCount,
    mergeTrains,
    partial: skipped.list.length > 0,
    skippedPRs: skipped.list,
  };
}

/** Merges every PR into the base. */
async function diagnose(
  { base, runner, budget, coordinator, skipped, concurrency }: AnalysisContext,
  prs: PullRequestRef[],
  staleThreshold: number
): Promise<{ diagnostics: PRDiagnostics[]; commits: Map<number, Set<string>> }> {
  const tasks = prs.map((pr) => {
    const labels: [string, string] = [base.refName, `#${pr.prNumber} (${pr.headRefName})`];
    return { id: `${pr.prNumber}`, ours: base.sha, theirs: pr.headSha, labels };
  });
  const evaluations = await coordinator.evaluateBatch(tasks, budget.phaseDeadline(0.5));

  const commits = new Map<number, Set<string>>();
  const diagnostics = await mapWithConcurrency(prs, concurrency, async (pr): Promise<PRDiagnostics> => {
    const baseEvaluation = evaluations.get(`${pr.prNumber}`)!;
    if (baseEvaluation.status === 'timeout') skipped.add('timeout', pr.prNumber);
    else if (isInconclusive(baseEvaluation)) skipped.add('evaluation_error', pr.prNumber);

    const own = await budget.run((timeout) => runner.read(['rev-list', `${base.sha}..${pr.headSha}`], { timeout }));
    const behind = await budget.run((timeout) =>
      runner.read(['rev-list', '--count', `${pr.headSha}..${base.sha}`], { timeout })
    );
    if (own !== undefined) commits.set(pr.prNumber, new Set(own.split('\n').filter(Boolean)));
    if (baseEvaluation.status !== 'timeout' && (own === undefined || behind === undefined)) {
      skipped.add('time_budget_exceeded', pr.prNumber);
    }
    const commitsBehindBase = behind === undefined ? null : Number(behind);
    return {
      ...pr,
      baseEvaluation,
      isNoOp: baseEvaluation.status === 'clean' && baseEvaluation.treeOid === base.treeOid,
      includesCommitsOfPRs: [],
      subsumedByPRs: [],
      identicalTreePRs: [],
      commitsBehindBase,
      commitsAheadOfBase: commits.get(pr.prNumber)?.size ?? null,
      isStale: commitsBehindBase !== null && commitsBehindBase > staleThreshold,
    };
  });
  return { diagnostics, commits };
}

/**
 * The PRs that can land, by number, with what decides which ones are compared. A PR that changes nothing should be
 * closed, not merged, so it is left out.
 */
async function readProfiles(
  { base, runner, budget, skipped, concurrency }: AnalysisContext,
  diagnostics: PRDiagnostics[],
  commits: Map<number, Set<string>>
): Promise<LandablePr[]> {
  const landable = diagnostics
    .flatMap((diag) =>
      diag.baseEvaluation.status === 'clean' && !diag.isNoOp ? [{ diag, treeOid: diag.baseEvaluation.treeOid }] : []
    )
    .sort((a, b) => a.diag.prNumber - b.diag.prNumber);

  const prs = await mapWithConcurrency(landable, concurrency, async ({ diag, treeOid }) => {
    const own = commits.get(diag.prNumber);
    if (!own) return [];
    const branches: [string, string] | undefined =
      diag.commitsBehindBase === 0 ? undefined : [base.sha, diag.headSha];
    const change = { landed: [base.treeOid, treeOid] as [string, string], commits: own, branches };
    const profile = await budget.run((timeout) => buildPathProfile(runner, change, timeout));
    return profile ? [{ diag, treeOid, profile }] : [];
  });
  const read = prs.flat();
  // The others will not be compared with the ones that are missing
  if (read.length < landable.length) {
    skipped.add('time_budget_exceeded', ...landable.map(({ diag }) => diag.prNumber));
  }
  return read;
}
