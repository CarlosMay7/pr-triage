import { BatchMergeCoordinator } from './core/batch-merge.js';
import { Budget } from './core/budget.js';
import { conflictFiles, describeFailure, isInconclusive, listFiles } from './core/evaluation.js';
import { landPullRequest, REBASE_WARNING } from './core/landing.js';
import type { GitHubClient } from './github/api.js';
import { fetchMergeQueue } from './github/merge-queue.js';
import { fetchPullRequest } from './github/pull-requests.js';
import { withTriageSession, type SessionOptions } from './session.js';
import { DEFAULT_TIME_BUDGET_MS } from './triage.js';
import type { MergeEvaluation, MergeMethod, PullRequestRef } from './types.js';
import { readToolVersion } from './version.js';

export interface CheckMergeQueueOptions extends SessionOptions, GitHubClient {
  /** PR that wants to enter the queue. */
  prNumber: number;
  /** Branch whose queue is checked (defaults to the PR's base). */
  baseRef?: string;
  /** Defaults to the method configured in the queue. */
  mergeMethod?: MergeMethod;
  /** Time for the merges, in milliseconds. Downloads are not included. */
  timeBudgetMs?: number;
}

export interface QueueEntryCheck {
  position: number;
  state: string;
  prNumber: number;
  title: string;
  headSha: string;
  /** This PR merged after everything ahead of it in the queue. */
  evaluation: MergeEvaluation;
  /** Files where the candidate conflicts once this PR has landed, but not before. */
  conflictsWithCandidate: string[];
}

/** 'unknown' means that something could not be evaluated: it is not a green light. */
export type QueueVerdict = 'ready' | 'blocked' | 'unknown';

export interface MergeQueueCheckReport {
  repo: string;
  branch: string;
  baseSha: string;
  toolVersion: string;
  timestamp: string;
  gitVersion: string;
  mergeMethod: MergeMethod;
  executionTimeMs: number;
  verdict: QueueVerdict;
  /** Why the verdict is not 'ready'. */
  reasons: string[];
  /** True when something could not be evaluated. */
  partial: boolean;
  /** Things to know that do not change the verdict. */
  warnings: string[];
  candidate: PullRequestRef;
  candidateIsNoOp: boolean;
  queueEnabled: boolean;
  alreadyInQueue: boolean;
  /** The PRs that will land before the candidate, in order. */
  queueEntries: QueueEntryCheck[];
  /** The candidate merged into the branch. */
  baseEvaluation: MergeEvaluation;
  /** The candidate merged after the queue. Null when it conflicts with the branch or nothing is ahead of it. */
  queueEvaluation: MergeEvaluation | null;
}

/** A commit with the queue landed up to one entry. */
interface QueueStep {
  commit: string;
  entry: QueueEntryCheck;
}

/**
 * Checks whether a PR would still merge when its turn comes: GitHub merges the queue one PR after another, so
 * the candidate has to merge after all the PRs ahead of it, not only into the branch.
 */
export async function checkAgainstMergeQueue(options: CheckMergeQueueOptions): Promise<MergeQueueCheckReport> {
  const startTime = Date.now();

  return withTriageSession(options, async ({ runner, sandbox, gitVersion, load }) => {
    const { pr: requested, state } = await fetchPullRequest(options, options.prNumber);
    const branch = options.baseRef?.trim() || requested.baseRefName;
    const queue = await fetchMergeQueue(options, branch);
    const mergeMethod = options.mergeMethod ?? queue?.mergeMethod ?? 'merge';

    // What is behind the candidate lands after it, and will have to adapt to it
    const entries = queue?.entries ?? [];
    const ownIndex = entries.findIndex((entry) => entry.pr.number === requested.number);
    const ahead = ownIndex === -1 ? entries : entries.slice(0, ownIndex);

    const { prs, bases } = await load([requested, ...ahead.map((entry) => entry.pr)], [branch]);
    const [candidate, ...queued] = prs;
    const base = bases.get(branch);
    if (!base) throw new Error(`Branch "${branch}" does not exist in ${options.owner}/${options.repo}`);

    const budget = new Budget(options.timeBudgetMs ?? DEFAULT_TIME_BUDGET_MS);
    const coordinator = new BatchMergeCoordinator({ sandbox, attributesFrom: base.sha });
    const mergeAfter = async (ours: string, pr: PullRequestRef): Promise<MergeEvaluation> => {
      const labels: [string, string] = [ours === base.sha ? branch : 'the queue', `#${pr.number} (${pr.headRefName})`];
      const task = { id: 'merge', ours, theirs: pr.headSha, labels };
      return (await coordinator.evaluateBatch([task], budget.phaseDeadline(1))).get('merge')!;
    };

    const blocked: string[] = [];
    const unknown: string[] = [];
    const warnings = mergeMethod === 'rebase' ? [REBASE_WARNING] : [];
    if (state !== 'OPEN') blocked.push(`PR #${candidate.number} is ${state.toLowerCase()}`);
    if (candidate.draft) {
      warnings.push(`PR #${candidate.number} is a draft: GitHub will not queue it until it is ready for review.`);
    }
    if (branch !== candidate.baseRefName) {
      warnings.push(`PR #${candidate.number} targets "${candidate.baseRefName}", but it was checked against "${branch}".`);
    }

    // 1. The candidate alone
    const baseEvaluation = await mergeAfter(base.sha, candidate);
    if (baseEvaluation.status === 'conflict') {
      blocked.push(`Conflicts with "${branch}" in ${listFiles(conflictFiles(baseEvaluation))}`);
    } else if (baseEvaluation.status !== 'clean') {
      const reasons = isInconclusive(baseEvaluation) ? unknown : blocked;
      reasons.push(`It could not be merged into "${branch}": ${describeFailure(baseEvaluation)}`);
    }

    // 2. The queue, one PR after another
    const queueEntries: QueueEntryCheck[] = [];
    const steps: QueueStep[] = [];
    let tip = base.sha;
    for (const [i, pr] of queued.entries()) {
      const { position, state: entryState } = ahead[i];
      const evaluation = await mergeAfter(tip, pr);
      const entry: QueueEntryCheck = {
        position,
        state: entryState,
        prNumber: pr.number,
        title: pr.title,
        headSha: pr.headSha,
        evaluation,
        conflictsWithCandidate: [],
      };
      queueEntries.push(entry);
      if (evaluation.status === 'conflict') {
        warnings.push(
          `Queued PR #${pr.number} (position ${position}) conflicts with what is ahead of it: ` +
            'GitHub will take it out of the queue, so it was left out.'
        );
        continue;
      }
      if (evaluation.status !== 'clean') {
        unknown.push(`Queued PR #${pr.number} (position ${position}) was not taken into account: ${describeFailure(evaluation)}`);
        continue;
      }
      tip = await landPullRequest(runner, mergeMethod, {
        onto: tip,
        head: pr.headSha,
        treeOid: evaluation.treeOid,
        prNumber: pr.number,
      });
      steps.push({ commit: tip, entry });
    }

    // 3. The candidate after the queue
    let queueEvaluation: MergeEvaluation | null = null;
    if (baseEvaluation.status === 'clean' && steps.length > 0) {
      queueEvaluation = await mergeAfter(tip, candidate);
      if (queueEvaluation.status === 'conflict') {
        await findCulprits(coordinator, budget, candidate, steps);
        const culprits = queueEntries.filter((entry) => entry.conflictsWithCandidate.length > 0);
        for (const { prNumber, position, conflictsWithCandidate } of culprits) {
          blocked.push(`Conflicts with queued PR #${prNumber} (position ${position}) in ${listFiles(conflictsWithCandidate)}`);
        }
        if (culprits.length === 0) blocked.push(`Conflicts with the queue in ${listFiles(conflictFiles(queueEvaluation))}`);
      } else if (queueEvaluation.status !== 'clean') {
        unknown.push(`It could not be merged after the queue: ${describeFailure(queueEvaluation)}`);
      }
    }

    return {
      repo: `${options.owner}/${options.repo}`,
      branch,
      baseSha: base.sha,
      toolVersion: readToolVersion(),
      timestamp: new Date().toISOString(),
      gitVersion,
      mergeMethod,
      executionTimeMs: Date.now() - startTime,
      verdict: blocked.length > 0 ? 'blocked' : unknown.length > 0 ? 'unknown' : 'ready',
      reasons: [...blocked, ...unknown],
      partial: unknown.length > 0,
      warnings,
      candidate,
      candidateIsNoOp: baseEvaluation.status === 'clean' && baseEvaluation.treeOid === base.treeOid,
      queueEnabled: queue !== null,
      alreadyInQueue: ownIndex !== -1,
      queueEntries,
      baseEvaluation,
      queueEvaluation,
    };
  });
}

/** Finds which queued PRs bring the conflicts in, by merging the candidate after every step of the queue. */
async function findCulprits(
  coordinator: BatchMergeCoordinator,
  budget: Budget,
  candidate: PullRequestRef,
  steps: QueueStep[]
): Promise<void> {
  const evaluations = await coordinator.evaluateBatch(
    steps.map(({ commit }) => ({ id: commit, ours: commit, theirs: candidate.headSha })),
    budget.phaseDeadline(1)
  );
  let known: string[] = [];
  for (const { commit, entry } of steps) {
    const evaluation = evaluations.get(commit)!;
    if (evaluation.status !== 'clean' && evaluation.status !== 'conflict') continue;
    const files = conflictFiles(evaluation);
    entry.conflictsWithCandidate = files.filter((file) => !known.includes(file));
    known = files;
  }
}
