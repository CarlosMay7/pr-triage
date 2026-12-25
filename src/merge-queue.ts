import { BatchMergeCoordinator, type MergeTask } from './core/batch-merge.js';
import type { GitExecutionMode } from './core/git-runner.js';
import { Budget } from './core/budget.js';
import { MergeRefs } from './core/merge-refs.js';
import { fetchMergeQueueEntries, fetchPullRequestByNumber } from './github/index.js';
import { withTriageSession, type SessionOptions } from './session.js';
import type { MergeEvaluation, PullRequestRef } from './types.js';

export interface CheckMergeQueueOptions extends SessionOptions {
  owner: string;
  repo: string;
  token: string;
  /** Pull Request number to evaluate against the active Merge Queue. */
  prNumber: number;
  /** Override target base branch (defaults to candidate PR's baseRefName). */
  baseRef?: string;
  /** Overall time budget in milliseconds (defaults to 60000). */
  timeBudgetMs?: number;
  /** Optional execution mode override (for testing commit-tree fallback on Git 2.45+). */
  executionMode?: GitExecutionMode;
  /** Injectable fetch implementation for testing without network access. */
  fetch?: typeof globalThis.fetch;
  /** Optional GraphQL endpoint override. */
  graphqlEndpoint?: string;
}

export interface QueueEntrySummary {
  position: number;
  state: string;
  prNumber: number;
  title: string;
  headSha: string;
  baseEvaluation: MergeEvaluation;
}

export interface QueuePairCheck {
  queuePrNumber: number;
  position: number;
  evaluation: MergeEvaluation;
}

export interface MergeQueueCheckReport {
  repo: string;
  branch: string;
  baseSha: string;
  baseTreeOid: string;
  gitVersion: string;
  gitExecutionMode: GitExecutionMode;
  executionTimeMs: number;
  queueEnabled: boolean;
  candidate: PullRequestRef;
  candidateBaseEvaluation: MergeEvaluation;
  candidateIsNoOp: boolean;
  alreadyInQueue: boolean;
  queueEntries: QueueEntrySummary[];
  pairwiseChecks: QueuePairCheck[];
  /**
   * Evaluation of merging the candidate PR on top of the cumulative combined state
   * of all clean PRs currently in the merge queue (`base + Q_1 + ... + Q_k + candidate`).
   * Null when the queue has no other clean PRs or the candidate already fails against base.
   */
  cumulativeQueueEvaluation: MergeEvaluation | null;
  canEnqueue: boolean;
  blockingReasons: string[];
}

const NO_EVALUATION: MergeEvaluation = { status: 'error', reason: 'git_fatal', stderr: 'No evaluation returned' };

const conflictFiles = (evaluation: MergeEvaluation): string => {
  if (evaluation.status !== 'conflict') return '';
  const files = new Set(evaluation.conflicts.flatMap((c) => c.paths));
  return files.size > 0 ? ` in ${[...files].join(', ')}` : '';
};

/**
 * Checks whether a candidate PR can cleanly enter the active GitHub Merge Queue
 * without conflicting with the base branch, any individual queued PR, or the
 * cumulative combination of all queued PRs (`base + Q_1 + ... + Q_k + candidate`).
 */
export async function checkAgainstMergeQueue(
  options: CheckMergeQueueOptions
): Promise<MergeQueueCheckReport> {
  const startTime = Date.now();
  const timeBudgetMs = options.timeBudgetMs ?? 60_000;
  const deadlineMs = startTime + timeBudgetMs;
  const { owner, repo, token, fetch, graphqlEndpoint: endpoint } = options;

  return withTriageSession(options, async (session) => {
    const { runner, sandbox, git } = session;
    const mode = options.executionMode ?? git.mode;

    const fetchedCandidate = await fetchPullRequestByNumber({ owner, repo, token, fetch, endpoint, prNumber: options.prNumber });
    const branch = options.baseRef?.trim() || fetchedCandidate.baseRefName;
    const queue = await fetchMergeQueueEntries({ owner, repo, token, fetch, endpoint, branch });
    const others = queue.entries.filter((e) => e.pr.number !== fetchedCandidate.number);

    // Only the candidate and the queued PRs are fetched
    const [candidate, ...queuedPrs] = await session.ingest([fetchedCandidate, ...others.map((e) => e.pr)]);

    const revParse = async (rev: string): Promise<string> => {
      const res = await runner.exec(['rev-parse', '--verify', rev]);
      if (res.exitCode !== 0) throw new Error(`Failed to resolve base branch "${branch}": ${res.stderr.trim()}`);
      return res.stdout.trim();
    };
    const baseSha = await revParse(`${await session.resolveBaseRef(branch)}^{commit}`);
    const baseTreeOid = await revParse(`${baseSha}^{tree}`);

    const oidLabels = new Map([candidate, ...queuedPrs].map((pr) => [pr.headSha, `#${pr.number} (${pr.headRefName})`]));
    const budget = new Budget({ deadlineMs });
    const refs = new MergeRefs(runner, budget, { mode, baseSha, baseTreeOid, oidLabels });
    const coordinator = new BatchMergeCoordinator({
      cwd: sandbox.repoDir,
      sandbox,
      oidLabels,
      timeoutMs: Math.max(1, deadlineMs - Date.now()),
      deadlineMs,
    });
    const evaluate = async (task: Omit<MergeTask, 'id'>): Promise<MergeEvaluation> =>
      (await coordinator.evaluateBatch([{ id: 'one', ...task }])).get('one') ?? NO_EVALUATION;

    // Phase 1: candidate + queued PRs onto the base (without a forced --merge-base)
    const phase1 = await coordinator.evaluateBatch(
      [candidate, ...queuedPrs].map((pr) => ({ id: `base-${pr.number}`, branchA: baseSha, branchB: pr.headSha }))
    );
    const candidateBaseEvaluation = phase1.get(`base-${candidate.number}`) ?? NO_EVALUATION;
    const queueEntries: QueueEntrySummary[] = others.map((entry, i) => ({
      position: entry.position,
      state: entry.state,
      prNumber: entry.pr.number,
      title: entry.pr.title,
      headSha: queuedPrs[i].headSha,
      baseEvaluation: phase1.get(`base-${entry.pr.number}`) ?? NO_EVALUATION,
    }));

    const pairwiseChecks: QueuePairCheck[] = [];
    const blockingReasons: string[] = [];
    let cumulativeQueueEvaluation: MergeEvaluation | null = null;

    if (candidateBaseEvaluation.status !== 'clean') {
      blockingReasons.push(
        candidateBaseEvaluation.status === 'conflict'
          ? `PR #${candidate.number} conflicts with base branch "${branch}"`
          : `PR #${candidate.number} failed base evaluation (${candidateBaseEvaluation.status})`
      );
    } else {
      const label = `#${candidate.number} (${candidate.headRefName})`;
      oidLabels.set(candidateBaseEvaluation.treeOid, label);
      const branchB = await refs.for(candidateBaseEvaluation.treeOid);

      const clean = queueEntries.flatMap((e) =>
        e.baseEvaluation.status === 'clean' ? [{ ...e, treeOid: e.baseEvaluation.treeOid }] : []
      );
      for (const e of clean) oidLabels.set(e.treeOid, `#${e.prNumber} (queue #${e.position})`);

      // Phase 2: candidate against each queued PR
      const tasks: MergeTask[] = [];
      for (const e of clean) {
        tasks.push({ id: `pair-${e.prNumber}`, base: refs.base, branchA: await refs.for(e.treeOid), branchB });
      }
      const pairs = await coordinator.evaluateBatch(tasks);
      for (const e of clean) {
        const evaluation = pairs.get(`pair-${e.prNumber}`) ?? NO_EVALUATION;
        pairwiseChecks.push({ queuePrNumber: e.prNumber, position: e.position, evaluation });
        if (evaluation.status === 'conflict') {
          blockingReasons.push(
            `Conflicts with queued PR #${e.prNumber} (position ${e.position})${conflictFiles(evaluation)}`
          );
        } else if (evaluation.status !== 'clean') {
          blockingReasons.push(`Pairwise evaluation against queued PR #${e.prNumber} failed (${evaluation.status})`);
        }
      }

      // Phase 3: base + Q_1 + ... + Q_k + candidate (cooperative, non-transitive conflicts)
      if (clean.length > 0) {
        let tail = clean[0].treeOid;
        const tailPrs = [clean[0].prNumber];
        const tailName = (sep: string) => tailPrs.map((n) => `#${n}`).join(sep);
        for (const e of clean.slice(1)) {
          const step = await evaluate({ base: refs.base, branchA: await refs.for(tail), branchB: await refs.for(e.treeOid) });
          if (step.status !== 'clean') continue;
          tail = step.treeOid;
          tailPrs.push(e.prNumber);
          oidLabels.set(tail, `queue[${tailName('+')}]`);
        }
        cumulativeQueueEvaluation = await evaluate({ base: refs.base, branchA: await refs.for(tail), branchB });
        const { status } = cumulativeQueueEvaluation;
        if (status === 'conflict' && pairwiseChecks.every((p) => p.evaluation.status === 'clean')) {
          blockingReasons.push(
            `Cooperative conflict against combined queue (${tailName(' + ')})${conflictFiles(cumulativeQueueEvaluation)}`
          );
        } else if (status !== 'clean' && status !== 'conflict') {
          blockingReasons.push(`Cumulative queue evaluation failed (${status})`);
        }
      }
    }

    return {
      repo: `${owner}/${repo}`,
      branch,
      baseSha,
      baseTreeOid,
      gitVersion: git.raw,
      gitExecutionMode: mode,
      executionTimeMs: Date.now() - startTime,
      queueEnabled: queue.enabled,
      candidate,
      candidateBaseEvaluation,
      candidateIsNoOp:
        candidateBaseEvaluation.status === 'clean' && candidateBaseEvaluation.treeOid === baseTreeOid,
      alreadyInQueue: others.length < queue.entries.length,
      queueEntries,
      pairwiseChecks,
      cumulativeQueueEvaluation,
      canEnqueue:
        candidateBaseEvaluation.status === 'clean' &&
        pairwiseChecks.every((p) => p.evaluation.status === 'clean') &&
        (cumulativeQueueEvaluation === null || cumulativeQueueEvaluation.status === 'clean'),
      blockingReasons,
    };
  });
}
