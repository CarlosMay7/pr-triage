import * as crypto from 'node:crypto';
import { MergeEvaluation, MergeTrainCandidate, PairRecord } from '../types.js';
import { BatchMergeCoordinator } from './batch-merge.js';
import { GitExecutionMode, GitRunner } from './git-runner.js';
import { GitSandbox } from './git-sandbox.js';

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

function isTimeoutError(err: unknown): boolean {
  return err instanceof Error && /timed out/i.test(err.message);
}

export class MergeTrainGrouper {
  private readonly runner: GitRunner;
  private readonly sandbox: GitSandbox;
  private readonly options: TrainGrouperOptions;
  private readonly now: () => number;

  constructor(runner: GitRunner, sandbox: GitSandbox, options?: TrainGrouperOptions) {
    this.runner = runner;
    this.sandbox = sandbox;
    this.options = options ?? {};
    this.now = options?.now ?? Date.now;
  }

  private isBudgetExceeded(deadlineMs?: number): boolean {
    const effectiveDeadline = deadlineMs ?? this.options.deadlineMs;
    return effectiveDeadline !== undefined && this.now() >= effectiveDeadline;
  }

  private remainingTimeoutMs(
    overrideTimeoutMs?: number,
    overrideDeadlineMs?: number
  ): number | undefined {
    const deadline = overrideDeadlineMs ?? this.options.deadlineMs;
    const baseTimeout = overrideTimeoutMs ?? this.options.timeoutMs;
    if (deadline !== undefined) {
      const remaining = Math.max(0, deadline - this.now());
      return baseTimeout !== undefined && baseTimeout > 0
        ? Math.min(baseTimeout, remaining)
        : remaining;
    }
    return baseTimeout;
  }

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
    const useFallback = executionMode === 'commit-tree-fallback-2.40+';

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
    const coordinator = new BatchMergeCoordinator({
      cwd: this.sandbox.repoDir,
      sandbox: this.sandbox,
      timeoutMs: this.options.timeoutMs,
      concurrency: this.options.concurrency,
      deadlineMs: this.options.deadlineMs,
      now: this.options.now,
    });

    const finalCandidates: MergeTrainCandidate[] = [];
    const expelledPrs: number[] = [];
    const syntheticCommitByTree = new Map<string, string>();
    const getOrCreateSyntheticCommit = async (treeOid: string): Promise<string> => {
      const existing = syntheticCommitByTree.get(treeOid);
      if (existing) return existing;
      const timeout = this.remainingTimeoutMs();
      if (this.options.deadlineMs !== undefined && (timeout ?? 0) <= 0) {
        throw new Error('Git command timed out after 0ms: time budget exceeded');
      }
      const commitSha = await this.runner.commitTree(treeOid, [baseSha], 'triage-proj', timeout);
      syntheticCommitByTree.set(treeOid, commitSha);
      return commitSha;
    };

    for (const train of tentativeTrains) {
      if (train.length === 0) continue;

      const verifiedTrainPrs: number[] = [train[0]];
      let currentTree = prTrees.get(train[0])!;
      let currentBranch = currentTree;
      let startIndex = 1;

      if (useFallback && train.length > 1) {
        if (this.isBudgetExceeded()) {
          this.options.onBudgetExceeded?.();
          expelledPrs.push(...train.slice(1));
          startIndex = train.length;
        } else {
          try {
            currentBranch = await getOrCreateSyntheticCommit(currentTree);
          } catch (err) {
            if (isTimeoutError(err)) {
              this.options.onBudgetExceeded?.();
              expelledPrs.push(...train.slice(1));
              startIndex = train.length;
            } else {
              throw err;
            }
          }
        }
      }

      for (let i = startIndex; i < train.length; i++) {
        if (this.isBudgetExceeded()) {
          this.options.onBudgetExceeded?.();
          expelledPrs.push(...train.slice(i));
          break;
        }

        const nextPr = train[i];
        const nextTree = prTrees.get(nextPr)!;
        let nextBranch = nextTree;
        if (useFallback) {
          try {
            nextBranch = await getOrCreateSyntheticCommit(nextTree);
          } catch (err) {
            if (isTimeoutError(err)) {
              this.options.onBudgetExceeded?.();
              expelledPrs.push(...train.slice(i));
              break;
            }
            throw err;
          }
        }

        // Perform cumulative 3-way merge between current accumulated state and next PR
        const evalMap = await coordinator.evaluateBatch(
          [
            {
              id: `cum-${verifiedTrainPrs.join('+')}-with-${nextPr}`,
              base: useFallback ? baseSha : baseTreeOid,
              branchA: currentBranch,
              branchB: nextBranch,
            },
          ],
          this.options.deadlineMs
        );

        const result = evalMap.get(`cum-${verifiedTrainPrs.join('+')}-with-${nextPr}`);
        if (result && result.status === 'clean') {
          // Success: next PR merges cleanly into the accumulated tree
          currentTree = result.treeOid;
          verifiedTrainPrs.push(nextPr);
          if (i + 1 < train.length) {
            if (useFallback) {
              if (this.isBudgetExceeded()) {
                this.options.onBudgetExceeded?.();
                expelledPrs.push(...train.slice(i + 1));
                break;
              }
              try {
                currentBranch = await getOrCreateSyntheticCommit(currentTree);
              } catch (err) {
                if (isTimeoutError(err)) {
                  this.options.onBudgetExceeded?.();
                  expelledPrs.push(...train.slice(i + 1));
                  break;
                }
                throw err;
              }
            } else {
              currentBranch = currentTree;
            }
          }
        } else if (result && result.status === 'timeout') {
          this.options.onBudgetExceeded?.();
          expelledPrs.push(...train.slice(i));
          break;
        } else {
          // Cooperative conflict detected: expel nextPr from this train
          expelledPrs.push(nextPr);
        }
      }

      // Compute total touched files
      const allTouched = new Set<string>();
      if (params.prModifiedFiles) {
        for (const pr of verifiedTrainPrs) {
          for (const f of params.prModifiedFiles.get(pr) ?? []) {
            allTouched.add(f);
          }
        }
      }

      const groupId = 'train-' + crypto
        .createHash('sha256')
        .update(verifiedTrainPrs.join(','))
        .digest('hex')
        .slice(0, 8);

      const verifiedByRealCommitChain =
        this.options.verifyWithRealCommitChain && prHeadShas && !this.isBudgetExceeded()
          ? (
              await this.verifyWithRealCommitChain(
                baseSha,
                verifiedTrainPrs,
                prHeadShas,
                this.remainingTimeoutMs(),
                this.options.deadlineMs
              )
            ).verified
          : false;

      finalCandidates.push({
        groupId,
        baseRefName,
        orderedPrNumbers: verifiedTrainPrs,
        combinedTreeOid: currentTree,
        verifiedByRealCommitChain,
        touchedFilesCount: allTouched.size,
      });
    }

    // Single-PR trains for expelled PRs
    for (const expelled of expelledPrs) {
      const tree = prTrees.get(expelled)!;
      const groupId = 'train-' + crypto
        .createHash('sha256')
        .update(String(expelled))
        .digest('hex')
        .slice(0, 8);

      if (this.options.verifyWithRealCommitChain && prHeadShas && this.isBudgetExceeded()) {
        this.options.onBudgetExceeded?.();
      }
      const verifiedByRealCommitChain =
        this.options.verifyWithRealCommitChain && prHeadShas && !this.isBudgetExceeded()
          ? (
              await this.verifyWithRealCommitChain(
                baseSha,
                [expelled],
                prHeadShas,
                this.remainingTimeoutMs(),
                this.options.deadlineMs
              )
            ).verified
          : false;

      finalCandidates.push({
        groupId,
        baseRefName,
        orderedPrNumbers: [expelled],
        combinedTreeOid: tree,
        verifiedByRealCommitChain,
        touchedFilesCount: params.prModifiedFiles?.get(expelled)?.length ?? 0,
      });
    }

    return finalCandidates;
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
    timeoutMs?: number,
    deadlineMs?: number
  ): Promise<RealCommitChainVerificationResult> {
    if (orderedPrNumbers.length === 0) {
      return { verified: false };
    }

    const effectiveTimeout = timeoutMs ?? this.options.timeoutMs;
    const effectiveDeadline =
      deadlineMs ??
      this.options.deadlineMs ??
      (timeoutMs !== undefined && timeoutMs > 0 ? this.now() + timeoutMs : undefined);

    const coordinator = new BatchMergeCoordinator({
      cwd: this.sandbox.repoDir,
      sandbox: this.sandbox,
      timeoutMs: effectiveTimeout,
      concurrency: this.options.concurrency,
      deadlineMs: effectiveDeadline,
      now: this.options.now,
    });

    let currentCommit = baseSha;
    let lastTreeOid: string | undefined;

    for (let i = 0; i < orderedPrNumbers.length; i++) {
      const prNum = orderedPrNumbers[i];
      const prHeadSha = prHeadShas.get(prNum);
      if (!prHeadSha) {
        return { verified: false, failedAtPr: prNum };
      }

      if (this.isBudgetExceeded(effectiveDeadline)) {
        this.options.onBudgetExceeded?.();
        return {
          verified: false,
          failedAtPr: prNum,
          evaluation: { status: 'timeout', timeoutMs: effectiveTimeout ?? 0 },
        };
      }

      const taskId = `real-chain-${i}-${prNum}`;
      const evalMap = await coordinator.evaluateBatch(
        [
          {
            id: taskId,
            branchA: currentCommit,
            branchB: prHeadSha,
          },
        ],
        effectiveDeadline
      );

      const evaluation = evalMap.get(taskId);
      if (!evaluation || evaluation.status !== 'clean') {
        if (evaluation?.status === 'timeout') {
          this.options.onBudgetExceeded?.();
        }
        return { verified: false, failedAtPr: prNum, evaluation };
      }

      lastTreeOid = evaluation.treeOid;
      if (i + 1 < orderedPrNumbers.length) {
        const remaining = this.remainingTimeoutMs(effectiveTimeout, effectiveDeadline);
        if (effectiveDeadline !== undefined && (remaining ?? 0) <= 0) {
          this.options.onBudgetExceeded?.();
          return {
            verified: false,
            failedAtPr: prNum,
            evaluation: { status: 'timeout', timeoutMs: effectiveTimeout ?? 0 },
          };
        }
        try {
          currentCommit = await this.runner.commitTree(
            evaluation.treeOid,
            [currentCommit, prHeadSha],
            `triage-train-merge #${prNum}`,
            remaining
          );
        } catch (err) {
          if (isTimeoutError(err)) {
            this.options.onBudgetExceeded?.();
            return {
              verified: false,
              failedAtPr: prNum,
              evaluation: { status: 'timeout', timeoutMs: effectiveTimeout ?? 0 },
            };
          }
          throw err;
        }
      }
    }

    return { verified: true, treeOid: lastTreeOid };
  }

  private pairKey(prA: number, prB: number): string {
    return prA < prB ? `${prA}-${prB}` : `${prB}-${prA}`;
  }
}
