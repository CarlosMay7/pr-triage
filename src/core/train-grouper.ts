import * as crypto from 'node:crypto';
import { MergeTrainCandidate, PairRecord } from '../types.js';
import { BatchMergeCoordinator } from './batch-merge.js';
import { GitRunner } from './git-runner.js';
import { GitSandbox } from './git-sandbox.js';

export interface TrainGrouperOptions {
  /** Reserved for future real commit-chain verification; currently tree-level only. */
  verifyWithRealCommitChain?: boolean;
  timeoutMs?: number;
}

export class MergeTrainGrouper {
  private readonly runner: GitRunner;
  private readonly sandbox: GitSandbox;
  private readonly options: TrainGrouperOptions;

  constructor(runner: GitRunner, sandbox: GitSandbox, options?: TrainGrouperOptions) {
    this.runner = runner;
    this.sandbox = sandbox;
    this.options = options ?? {};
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
    prModifiedFiles?: Map<number, string[]>;
    pairMatrix: PairRecord[];
  }): Promise<MergeTrainCandidate[]> {
    const { baseRefName, baseTreeOid, prNumbers, prTrees, pairMatrix } = params;
    if (prNumbers.length === 0) return [];

    // Validate every requested PR has a projected tree OID before running merges
    for (const pr of prNumbers) {
      if (!prTrees.has(pr)) {
        throw new Error(`Missing projected tree OID for PR #${pr}`);
      }
    }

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
    });

    const finalCandidates: MergeTrainCandidate[] = [];
    const expelledPrs: number[] = [];

    for (const train of tentativeTrains) {
      if (train.length === 0) continue;

      const verifiedTrainPrs: number[] = [train[0]];
      let currentTree = prTrees.get(train[0])!;

      for (let i = 1; i < train.length; i++) {
        const nextPr = train[i];
        const nextTree = prTrees.get(nextPr)!;

        // Perform cumulative 3-way merge between current accumulated tree and next PR tree
        const evalMap = await coordinator.evaluateBatch([
          {
            id: `cum-${verifiedTrainPrs.join('+')}-with-${nextPr}`,
            base: baseTreeOid,
            branchA: currentTree,
            branchB: nextTree,
          },
        ]);

        const result = evalMap.get(`cum-${verifiedTrainPrs.join('+')}-with-${nextPr}`);
        if (result && result.status === 'clean') {
          // Success: next PR merges cleanly into the accumulated tree
          currentTree = result.treeOid;
          verifiedTrainPrs.push(nextPr);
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

      finalCandidates.push({
        groupId,
        baseRefName,
        orderedPrNumbers: verifiedTrainPrs,
        combinedTreeOid: currentTree,
        verifiedByRealCommitChain: false,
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

      finalCandidates.push({
        groupId,
        baseRefName,
        orderedPrNumbers: [expelled],
        combinedTreeOid: tree,
        verifiedByRealCommitChain: false,
        touchedFilesCount: params.prModifiedFiles?.get(expelled)?.length ?? 0,
      });
    }

    return finalCandidates;
  }

  private pairKey(prA: number, prB: number): string {
    return prA < prB ? `${prA}-${prB}` : `${prB}-${prA}`;
  }
}
