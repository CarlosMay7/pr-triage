import * as crypto from 'node:crypto';
import { MergeEvaluation, MergeTrainCandidate, PairRecord } from '../types.js';
import { BatchMergeCoordinator } from './batch-merge.js';
import { Budget } from './budget.js';
import { GitExecutionMode, GitRunner } from './git-runner.js';
import { GitSandbox } from './git-sandbox.js';
import { MergeRefs } from './merge-refs.js';

export interface TrainGrouperOptions {
  /** When true (and prHeadShas are supplied), verifies final trains via real sequential commits. */
  verifyWithRealCommitChain?: boolean;
  executionMode?: GitExecutionMode;
  timeoutMs?: number;
  concurrency?: number;
  deadlineMs?: number;
  now?: () => number;
  onBudgetExceeded?: () => void;
}

export interface RealCommitChainVerificationResult {
  verified: boolean;
  treeOid?: string;
  failedAtPr?: number;
  evaluation?: MergeEvaluation;
}

const trainId = (prs: number[]): string =>
  'train-' + crypto.createHash('sha256').update(prs.join(',')).digest('hex').slice(0, 8);

export class MergeTrainGrouper {
  constructor(
    private readonly runner: GitRunner,
    private readonly sandbox: GitSandbox,
    private readonly options: TrainGrouperOptions = {}
  ) {}

  /**
   * Partitions compatible PRs into candidate merge trains and validates each train
   * via cumulative sequential 3-way merges to eliminate cooperative non-transitive conflicts.
   */
  public async computeMergeTrains(params: {
    baseRefName: string;
    baseSha: string;
    baseTreeOid: string;
    prNumbers: number[];
    prTrees: Map<number, string>;
    prHeadShas?: Map<number, string>;
    prModifiedFiles?: Map<number, string[]>;
    pairMatrix: PairRecord[];
  }): Promise<MergeTrainCandidate[]> {
    const { baseRefName, baseSha, baseTreeOid, prNumbers, prTrees, prHeadShas, pairMatrix } = params;
    if (prNumbers.length === 0) return [];

    // Validate every requested PR has a projected tree OID before running merges
    for (const pr of prNumbers) {
      if (!prTrees.has(pr)) {
        throw new Error(`Missing projected tree OID for PR #${pr}`);
      }
    }

    const executionMode: GitExecutionMode =
      this.options.executionMode ?? (await this.runner.getVersion()).mode;

    // 1. Build Conflict Graph: treat non-clean evaluations (conflict/error/timeout)
    //    and skipped pairs (mega_pr/time_budget_exceeded) as incompatible
    const conflictSet = new Set<string>();
    for (const record of pairMatrix) {
      if (
        (record.status.state === 'evaluated' && record.status.evaluation.status !== 'clean') ||
        record.status.state === 'skipped'
      ) {
        conflictSet.add(this.pairKey(record.prA, record.prB));
      }
    }

    // 2. Greedy Graph Coloring / Partitioning
    // Sort PRs deterministically
    const sortedPrs = [...prNumbers].sort((a, b) => a - b);
    const tentativeTrains: number[][] = [];

    for (const pr of sortedPrs) {
      let placed = false;
      for (const train of tentativeTrains) {
        // Check if `pr` conflicts with any PR already in this train
        const hasConflict = train.some((existing) => conflictSet.has(this.pairKey(existing, pr)));
        if (!hasConflict) {
          train.push(pr);
          placed = true;
          break;
        }
      }
      if (!placed) {
        tentativeTrains.push([pr]);
      }
    }

    // 3. Cumulative Sequential Verification:
    // T^(1) = T_1
    // T^(j) = merge(baseTree, T^(j-1), T_j)
    // If conflict detected, expel pr_j from train to handle non-transitivity
    const { timeoutMs, deadlineMs, now, concurrency, onBudgetExceeded } = this.options;
    const budget = new Budget({ deadlineMs, timeoutMs, now, onExceeded: onBudgetExceeded });
    const refs = new MergeRefs(this.runner, budget, { mode: executionMode, baseSha, baseTreeOid });
    const coordinator = new BatchMergeCoordinator({
      cwd: this.sandbox.repoDir,
      sandbox: this.sandbox,
      timeoutMs,
      concurrency,
      deadlineMs,
      now,
    });

    const verifiedTrains: Array<{ prs: number[]; treeOid: string }> = [];
    const expelledPrs: number[] = [];
    for (const train of tentativeTrains) {
      const verified = { prs: [train[0]], treeOid: prTrees.get(train[0])! };
      verifiedTrains.push(verified);
      for (let i = 1; i < train.length; i++) {
        const step = await budget.run(async () => {
          const id = `cum-${train[i]}`;
          const task = {
            id,
            base: refs.base,
            branchA: await refs.for(verified.treeOid),
            branchB: await refs.for(prTrees.get(train[i])!),
          };
          return (await coordinator.evaluateBatch([task], deadlineMs)).get(id);
        });
        if (!step || step.status === 'timeout') {
          budget.markExceeded();
          expelledPrs.push(...train.slice(i));
          break;
        }
        if (step.status === 'clean') {
          verified.prs.push(train[i]);
          verified.treeOid = step.treeOid;
        } else {
          expelledPrs.push(train[i]); // cooperative conflict
        }
      }
    }
    // Every expelled PR travels alone
    for (const pr of expelledPrs) verifiedTrains.push({ prs: [pr], treeOid: prTrees.get(pr)! });

    const candidates: MergeTrainCandidate[] = [];
    for (const { prs, treeOid } of verifiedTrains) {
      candidates.push({
        groupId: trainId(prs),
        baseRefName,
        orderedPrNumbers: prs,
        combinedTreeOid: treeOid,
        verifiedByRealCommitChain:
          this.options.verifyWithRealCommitChain && prHeadShas
            ? (await this.verifyWithRealCommitChain(baseSha, prs, prHeadShas)).verified
            : false,
        touchedFilesCount: new Set(prs.flatMap((pr) => params.prModifiedFiles?.get(pr) ?? [])).size,
      });
    }
    return candidates;
  }

  /**
   * Verifies a candidate merge train by chaining real sequential commits
   * (`merge-tree` without forced `--merge-base` against each PR's real head commit,
   * advancing via 2-parent `commit-tree` merges inside the sandbox).
   */
  public async verifyWithRealCommitChain(
    baseSha: string,
    orderedPrNumbers: number[],
    prHeadShas: Map<number, string>,
    timeoutMs = this.options.timeoutMs,
    deadlineMs = this.options.deadlineMs
  ): Promise<RealCommitChainVerificationResult> {
    if (orderedPrNumbers.length === 0) return { verified: false };
    const { now, concurrency, onBudgetExceeded } = this.options;
    const budget = new Budget({ deadlineMs, timeoutMs, now, onExceeded: onBudgetExceeded });
    const coordinator = new BatchMergeCoordinator({
      cwd: this.sandbox.repoDir,
      sandbox: this.sandbox,
      timeoutMs,
      concurrency,
      deadlineMs,
      now,
    });

    let tip = baseSha;
    let treeOid: string | undefined;
    for (const prNum of orderedPrNumbers) {
      const head = prHeadShas.get(prNum);
      if (!head) return { verified: false, failedAtPr: prNum };
      const evaluation: MergeEvaluation = (await budget.run(async (timeout) => {
        const step = (await coordinator.evaluateBatch([{ id: 'step', branchA: tip, branchB: head }], deadlineMs)).get('step')!;
        if (step.status === 'clean' && prNum !== orderedPrNumbers.at(-1)) {
          tip = await this.runner.commitTree(step.treeOid, [tip, head], `triage-train-merge #${prNum}`, timeout);
        }
        return step;
      })) ?? { status: 'timeout', timeoutMs: timeoutMs ?? 0 };
      if (evaluation.status === 'timeout') budget.markExceeded();
      if (evaluation.status !== 'clean') return { verified: false, failedAtPr: prNum, evaluation };
      treeOid = evaluation.treeOid;
    }
    return { verified: true, treeOid };
  }

  private pairKey(prA: number, prB: number): string {
    return prA < prB ? `${prA}-${prB}` : `${prB}-${prA}`;
  }
}
