import {
  BaseBranchReport,
  PairRecord,
  PRDiagnostics,
  PRPathProfile,
  PullRequestRef,
} from '../types.js';
import { GitExecutionMode, GitRunner } from './git-runner.js';
import { GitSandbox } from './git-sandbox.js';
import {
  assertValidGitRef,
  BatchMergeCoordinator,
  getDefaultConcurrency,
  MergeTask,
} from './batch-merge.js';
import { PathPruner, PrunerOptions } from './pruner.js';

import { MergeTrainGrouper } from './train-grouper.js';

const MAX_COMMITS_FOR_ANCESTRY_SET = 5000;

export interface AnalyzerOptions extends PrunerOptions {
  upstreamRepo: string;
  staleThreshold?: number;
  timeBudgetMs?: number;
  executionMode?: GitExecutionMode;
  verifyWithRealCommitChain?: boolean;
  concurrency?: number;
  now?: () => number;
}

export type BaseBranchAnalysisResult = BaseBranchReport & { partial: boolean };

function isTimeoutError(err: unknown): boolean {
  return err instanceof Error && /timed out/i.test(err.message);
}

async function mapWithConcurrency<T, R>(
  items: T[],
  concurrency: number,
  fn: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(items.length);
  if (items.length === 0) return results;
  let nextIndex = 0;
  const workerCount = Math.min(Math.max(1, concurrency), items.length);
  const workers = Array.from({ length: workerCount }, async () => {
    while (nextIndex < items.length) {
      const current = nextIndex++;
      results[current] = await fn(items[current], current);
    }
  });
  await Promise.all(workers);
  return results;
}

export class TriageAnalyzer {
  private readonly runner: GitRunner;
  private readonly sandbox: GitSandbox;
  private readonly pruner: PathPruner;
  private readonly options: {
    upstreamRepo: string;
    staleThreshold: number;
    maxFilesPerPR: number;
    ignoreHotFiles: string[];
    timeBudgetMs: number;
    executionMode?: GitExecutionMode;
    verifyWithRealCommitChain: boolean;
    concurrency: number;
    now: () => number;
  };

  constructor(runner: GitRunner, sandbox: GitSandbox, options: AnalyzerOptions) {
    this.runner = runner;
    this.sandbox = sandbox;
    this.pruner = new PathPruner(runner, options);
    this.options = {
      upstreamRepo: options.upstreamRepo,
      staleThreshold: options.staleThreshold ?? 10,
      maxFilesPerPR: options.maxFilesPerPR ?? 500,
      ignoreHotFiles: options.ignoreHotFiles ?? [],
      timeBudgetMs: options.timeBudgetMs ?? 60000,
      executionMode: options.executionMode,
      verifyWithRealCommitChain: options.verifyWithRealCommitChain ?? false,
      concurrency:
        options.concurrency !== undefined
          ? Math.max(1, Math.floor(Number.isFinite(options.concurrency) ? options.concurrency : 1))
          : getDefaultConcurrency(),
      now: options.now ?? Date.now,
    };
  }

  /**
   * Runs Phase 1 (Base evaluation), Phase 2 (Pairwise cross-evaluation),
   * and Phase 3 (Merge train grouping) for all open PRs targeting a base branch.
   */
  public async analyzeBase(
    baseRefName: string,
    prs: PullRequestRef[]
  ): Promise<BaseBranchAnalysisResult> {
    assertValidGitRef(baseRefName, 'baseRefName');
    const baseRev = await this.runner.exec(['rev-parse', '--verify', `${baseRefName}^{commit}`]);
    if (baseRev.exitCode !== 0 || !baseRev.stdout.trim()) {
      throw new Error(
        `Failed to resolve base ref '${baseRefName}' (exit ${baseRev.exitCode}): ${baseRev.stderr.trim()}`
      );
    }
    const baseSha = baseRev.stdout.trim();

    const treeRev = await this.runner.exec(['rev-parse', '--verify', `${baseSha}^{tree}`]);
    if (treeRev.exitCode !== 0 || !treeRev.stdout.trim()) {
      throw new Error(
        `Failed to resolve tree for base '${baseSha}' (exit ${treeRev.exitCode}): ${treeRev.stderr.trim()}`
      );
    }
    const baseTreeOid = treeRev.stdout.trim();

    // Determine execution mode (native trees on Git >= 2.45, commit-tree fallback on 2.40-2.44)
    const executionMode: GitExecutionMode =
      this.options.executionMode ?? (await this.runner.getVersion()).mode;

    // Validate all PR head SHAs and optional CI metadata SHAs before invoking git commands
    for (const pr of prs) {
      assertValidGitRef(pr.headSha, `pr#${pr.number}.headSha`);
      if (pr.lastCiCommitSha) {
        assertValidGitRef(pr.lastCiCommitSha, `pr#${pr.number}.lastCiCommitSha`);
      }
      if (pr.lastCiBaseSha) {
        assertValidGitRef(pr.lastCiBaseSha, `pr#${pr.number}.lastCiBaseSha`);
      }
    }

    const now = this.options.now;
    const deadlineMs = now() + this.options.timeBudgetMs;
    const isBudgetExceeded = () => now() >= deadlineMs;
    const remainingMs = () => Math.max(0, deadlineMs - now());
    const concurrency = this.options.concurrency;
    let partial = false;

    // Map OIDs to human labels: Map<treeOid/sha, "#prNumber (branch)">
    const oidLabels = new Map<string, string>();
    for (const pr of prs) {
      oidLabels.set(pr.headSha, `#${pr.number} (${pr.headRefName})`);
    }

    // -------------------------------------------------------------
    // FASE 1: Direct Base Evaluation
    // -------------------------------------------------------------
    const coordinator = new BatchMergeCoordinator({
      cwd: this.sandbox.repoDir,
      sandbox: this.sandbox,
      oidLabels,
      timeoutMs: this.options.timeBudgetMs,
      concurrency,
      deadlineMs,
      now,
    });

    // Omit `base` so git merge-tree computes the true merge-base(baseSha, pr.headSha).
    const phase1Tasks: MergeTask[] = prs.map((pr) => ({
      id: `p1-${pr.number}`,
      branchA: baseSha,
      branchB: pr.headSha,
    }));

    const phase1Results = await coordinator.evaluateBatch(phase1Tasks, deadlineMs);

    for (const evalResult of phase1Results.values()) {
      if (evalResult.status === 'timeout') {
        partial = true;
        break;
      }
    }

    // Compute behind/ahead counts for all PRs with bounded concurrency
    const revCounts = await mapWithConcurrency(prs, concurrency, async (pr) => {
      const timeout = remainingMs();
      if (timeout <= 0) {
        partial = true;
        return { commitsBehind: 0, commitsAhead: 0, ok: false };
      }
      try {
        const revList = await this.runner.exec(
          ['rev-list', '--left-right', '--count', `${baseSha}...${pr.headSha}`],
          { timeout }
        );
        if (revList.exitCode === 0) {
          const parts = revList.stdout.trim().split(/\s+/);
          if (parts.length === 2) {
            return {
              commitsBehind: parseInt(parts[0], 10) || 0,
              commitsAhead: parseInt(parts[1], 10) || 0,
              ok: true,
            };
          }
        }
      } catch (err) {
        if (isTimeoutError(err)) {
          partial = true;
        } else {
          throw err;
        }
      }
      return { commitsBehind: 0, commitsAhead: 0, ok: false };
    });

    // Deduplicate and compute CI base distances with bounded concurrency
    const uniqueCiBaseShas = Array.from(
      new Set(
        prs
          .filter((pr) => !(pr.lastCiCommitSha && pr.lastCiCommitSha !== pr.headSha) && pr.lastCiBaseSha)
          .map((pr) => pr.lastCiBaseSha!)
      )
    );
    const ciBehindCache = new Map<string, number>();
    await mapWithConcurrency(uniqueCiBaseShas, concurrency, async (ciBaseSha) => {
      const timeout = remainingMs();
      if (timeout <= 0) {
        partial = true;
        return;
      }
      try {
        const ciRevList = await this.runner.exec(
          ['rev-list', '--count', `${ciBaseSha}..${baseSha}`],
          { timeout }
        );
        if (ciRevList.exitCode === 0) {
          const ciBehind = parseInt(ciRevList.stdout.trim(), 10);
          if (!Number.isNaN(ciBehind)) {
            ciBehindCache.set(ciBaseSha, ciBehind);
          }
        }
      } catch (err) {
        if (isTimeoutError(err)) {
          partial = true;
        } else {
          throw err;
        }
      }
    });

    const diagnosticsMap = new Map<number, PRDiagnostics>();
    const cleanPRTrees = new Map<number, string>(); // prNumber -> treeOid
    const revCountOk = new Map<number, boolean>();

    for (let idx = 0; idx < prs.length; idx++) {
      const pr = prs[idx];
      const evaluation = phase1Results.get(`p1-${pr.number}`) ?? {
        status: 'error',
        reason: 'git_fatal',
        stderr: 'No evaluation returned',
      };

      let isNoOp = false;
      if (evaluation.status === 'clean') {
        cleanPRTrees.set(pr.number, evaluation.treeOid);
        oidLabels.set(evaluation.treeOid, `#${pr.number} (${pr.headRefName})`);
        isNoOp = evaluation.treeOid === baseTreeOid;
      }

      const { commitsBehind, commitsAhead, ok } = revCounts[idx];
      revCountOk.set(pr.number, ok);

      // Stale CI detection (RFC §1.3 & §6):
      // Prefer CI metadata when present; fall back to commit distance from base.
      let isStale = commitsBehind > this.options.staleThreshold;
      if (pr.lastCiCommitSha && pr.lastCiCommitSha !== pr.headSha) {
        isStale = true;
      } else if (pr.lastCiBaseSha && ciBehindCache.has(pr.lastCiBaseSha)) {
        isStale = ciBehindCache.get(pr.lastCiBaseSha)! > this.options.staleThreshold;
      }

      diagnosticsMap.set(pr.number, {
        prNumber: pr.number,
        title: pr.title,
        author: pr.author,
        headRepo: pr.headRepo,
        headRefName: pr.headRefName,
        baseRefName: pr.baseRefName,
        headSha: pr.headSha,
        baseEvaluation: evaluation,
        isNoOp,
        includesCommitsOfPRs: [],
        subsumedByPRs: [],
        identicalTreePRs: [],
        commitsBehindBase: commitsBehind,
        commitsAheadOfBase: commitsAhead,
        isStale,
      });
    }

    // -------------------------------------------------------------
    // Relaciones entre PRs: Stacked, Ancestry Includes, Identical Trees
    // (RFC §5.1 precedence)
    // -------------------------------------------------------------
    for (const pr of prs) {
      const diag = diagnosticsMap.get(pr.number)!;

      // 1. Stacked PR
      const parentPR = prs.find(
        (other) =>
          other.number !== pr.number &&
          pr.baseRefName === other.headRefName &&
          other.headRepo === this.options.upstreamRepo
      );
      if (parentPR) {
        diag.stackedOnPR = parentPR.number;
      }

      // 2. Identical trees (among clean PRs)
      const treeA = cleanPRTrees.get(pr.number);
      if (treeA && treeA !== baseTreeOid) {
        for (const other of prs) {
          if (other.number === pr.number) continue;
          const treeB = cleanPRTrees.get(other.number);
          if (treeB && treeA === treeB) {
            diag.identicalTreePRs.push(other.number);
          }
        }
      }
    }

    // 3. Ancestry includes (only between clean PRs targeting the same base branch,
    //    excluding stacked parent relationships).
    //    Compute each candidate PR's `rev-list baseSha..headSha` set once in O(N)
    //    so ancestry checks against PRs ahead of base are O(1) in-memory Set lookups.
    const cleanPrsByBase = new Map<string, PullRequestRef[]>();
    for (const pr of prs) {
      if (!cleanPRTrees.has(pr.number)) continue;
      let group = cleanPrsByBase.get(pr.baseRefName);
      if (!group) {
        group = [];
        cleanPrsByBase.set(pr.baseRefName, group);
      }
      group.push(pr);
    }

    const commitSets = new Map<number, Set<string>>();
    const prsNeedingCommitSet: PullRequestRef[] = [];
    for (const group of cleanPrsByBase.values()) {
      if (group.length < 2) continue;
      let minPositiveAhead = Infinity;
      for (const pr of group) {
        if (!revCountOk.get(pr.number)) continue;
        const ahead = diagnosticsMap.get(pr.number)!.commitsAheadOfBase;
        if (ahead > 0 && ahead < minPositiveAhead) {
          minPositiveAhead = ahead;
        }
      }
      if (!Number.isFinite(minPositiveAhead)) continue;
      for (const pr of group) {
        if (!revCountOk.get(pr.number)) continue;
        const ahead = diagnosticsMap.get(pr.number)!.commitsAheadOfBase;
        if (ahead > minPositiveAhead && ahead <= MAX_COMMITS_FOR_ANCESTRY_SET) {
          prsNeedingCommitSet.push(pr);
        }
      }
    }

    if (prsNeedingCommitSet.length > 0 && !isBudgetExceeded()) {
      await mapWithConcurrency(prsNeedingCommitSet, concurrency, async (pr) => {
        const timeout = remainingMs();
        if (timeout <= 0) {
          partial = true;
          return;
        }
        try {
          const revRes = await this.runner.exec(['rev-list', `${baseSha}..${pr.headSha}`], {
            timeout,
          });
          if (revRes.exitCode === 0) {
            const set = new Set<string>();
            const trimmed = revRes.stdout.trim();
            if (trimmed) {
              for (const sha of trimmed.split(/\r?\n/)) {
                if (sha) set.add(sha);
              }
            }
            commitSets.set(pr.number, set);
          }
        } catch (err) {
          if (isTimeoutError(err)) {
            partial = true;
          } else {
            throw err;
          }
        }
      });
    }

    const fallbackAncestryPairs: Array<{ ancestor: PullRequestRef; descendant: PullRequestRef }> = [];

    for (const group of cleanPrsByBase.values()) {
      for (let i = 0; i < group.length; i++) {
        const prA = group[i];
        for (let j = i + 1; j < group.length; j++) {
          const prB = group[j];
          if (prA.headSha === prB.headSha) continue;

          const checkOrder = (ancestor: PullRequestRef, descendant: PullRequestRef) => {
            const ancDiag = diagnosticsMap.get(ancestor.number)!;
            const descDiag = diagnosticsMap.get(descendant.number)!;
            if (descDiag.stackedOnPR === ancestor.number) return;
            if (!revCountOk.get(ancestor.number) || !revCountOk.get(descendant.number)) {
              if (isBudgetExceeded()) {
                partial = true;
              } else {
                fallbackAncestryPairs.push({ ancestor, descendant });
              }
              return;
            }

            if (ancDiag.commitsAheadOfBase > 0) {
              // Strict subset proof: if B is ahead of base and B is a strict ancestor of A,
              // then |base..A| > |base..B| and B.headSha ∈ (base..A).
              if (descDiag.commitsAheadOfBase <= ancDiag.commitsAheadOfBase) return;
              const descSet = commitSets.get(descendant.number);
              if (descSet) {
                if (descSet.has(ancestor.headSha)) {
                  descDiag.includesCommitsOfPRs.push(ancestor.number);
                }
              } else if (isBudgetExceeded()) {
                partial = true;
              } else {
                fallbackAncestryPairs.push({ ancestor, descendant });
              }
            } else if (ancestor.headSha === baseSha) {
              if (descDiag.commitsBehindBase === 0) {
                descDiag.includesCommitsOfPRs.push(ancestor.number);
              }
            } else if (isBudgetExceeded()) {
              partial = true;
            } else {
              fallbackAncestryPairs.push({ ancestor, descendant });
            }
          };

          checkOrder(prB, prA);
          checkOrder(prA, prB);
        }
      }
    }

    if (fallbackAncestryPairs.length > 0 && !isBudgetExceeded()) {
      await mapWithConcurrency(fallbackAncestryPairs, concurrency, async ({ ancestor, descendant }) => {
        const timeout = remainingMs();
        if (timeout <= 0) {
          partial = true;
          return;
        }
        try {
          const res = await this.runner.exec(
            ['merge-base', '--is-ancestor', ancestor.headSha, descendant.headSha],
            { timeout }
          );
          if (res.exitCode === 0) {
            const descDiag = diagnosticsMap.get(descendant.number)!;
            if (!descDiag.includesCommitsOfPRs.includes(ancestor.number)) {
              descDiag.includesCommitsOfPRs.push(ancestor.number);
            }
          }
        } catch (err) {
          if (isTimeoutError(err)) {
            partial = true;
          } else {
            throw err;
          }
        }
      });
    } else if (fallbackAncestryPairs.length > 0) {
      partial = true;
    }

    // -------------------------------------------------------------
    // FASE 2: Pairwise Cross-Evaluation
    // -------------------------------------------------------------
    const cleanPrNumbers = Array.from(cleanPRTrees.keys()).sort((a, b) => a - b);
    const pairMatrix: PairRecord[] = [];

    // Build profiles for clean PRs (pre-warm base dir counts once before parallel diff-tree)
    const profiles = new Map<number, PRPathProfile>();
    if (cleanPrNumbers.length > 0 && !isBudgetExceeded()) {
      if (cleanPrNumbers.length > 1) {
        await this.pruner.getBaseDirCounts(baseTreeOid);
      }
      await mapWithConcurrency(cleanPrNumbers, concurrency, async (prNum) => {
        if (isBudgetExceeded()) {
          partial = true;
          return;
        }
        const treeOid = cleanPRTrees.get(prNum)!;
        const profile = await this.pruner.buildProfile(prNum, baseTreeOid, treeOid);
        profiles.set(prNum, profile);
      });
    } else if (cleanPrNumbers.length > 1 && isBudgetExceeded()) {
      partial = true;
    }

    const useFallback = executionMode === 'commit-tree-fallback-2.40+';
    const syntheticCommitByTree = new Map<string, string>();
    const getOrCreateSyntheticCommit = async (
      treeOid: string,
      prNumber?: number
    ): Promise<string> => {
      const existing = syntheticCommitByTree.get(treeOid);
      if (existing) return existing;
      const timeout = remainingMs();
      if (timeout <= 0) {
        throw new Error('Git command timed out after 0ms: time budget exceeded');
      }
      const commitSha = await this.runner.commitTree(treeOid, [baseSha], 'triage-proj', timeout);
      syntheticCommitByTree.set(treeOid, commitSha);
      if (prNumber !== undefined) {
        const label = oidLabels.get(treeOid);
        if (label) {
          oidLabels.set(commitSha, label);
        }
      }
      return commitSha;
    };

    const phase2Tasks: MergeTask[] = [];
    const taskPairMap = new Map<string, { prA: number; prB: number }>();

    for (let i = 0; i < cleanPrNumbers.length; i++) {
      for (let j = i + 1; j < cleanPrNumbers.length; j++) {
        const prA = cleanPrNumbers[i];
        const prB = cleanPrNumbers[j];
        const profA = profiles.get(prA);
        const profB = profiles.get(prB);

        if (!profA || !profB) {
          partial = true;
          pairMatrix.push({
            prA,
            prB,
            status: { state: 'skipped', reason: 'time_budget_exceeded' },
          });
          continue;
        }

        const pruneResult = this.pruner.evaluatePair(profA, profB);

        if (!pruneResult.shouldEvaluate) {
          if (pruneResult.reason === 'mega_pr') {
            pairMatrix.push({
              prA,
              prB,
              status: { state: 'skipped', reason: 'mega_pr' },
            });
          } else {
            pairMatrix.push({
              prA,
              prB,
              status: { state: 'pruned' },
            });
          }
          continue;
        }

        if (isBudgetExceeded()) {
          partial = true;
          pairMatrix.push({
            prA,
            prB,
            status: { state: 'skipped', reason: 'time_budget_exceeded' },
          });
          continue;
        }

        // Candidate pair -> evaluate with merge-tree
        const taskId = `p2-${prA}-${prB}`;
        const treeA = cleanPRTrees.get(prA)!;
        const treeB = cleanPRTrees.get(prB)!;

        if (useFallback) {
          try {
            const commitA = await getOrCreateSyntheticCommit(treeA, prA);
            const commitB = await getOrCreateSyntheticCommit(treeB, prB);
            phase2Tasks.push({
              id: taskId,
              base: baseSha,
              branchA: commitA,
              branchB: commitB,
            });
          } catch (err) {
            if (isTimeoutError(err)) {
              partial = true;
              pairMatrix.push({
                prA,
                prB,
                status: { state: 'skipped', reason: 'time_budget_exceeded' },
              });
              continue;
            }
            throw err;
          }
        } else {
          phase2Tasks.push({
            id: taskId,
            base: baseTreeOid,
            branchA: treeA,
            branchB: treeB,
          });
        }
        taskPairMap.set(taskId, { prA, prB });
      }
    }

    if (phase2Tasks.length > 0) {
      if (isBudgetExceeded()) {
        partial = true;
        for (const task of phase2Tasks) {
          const { prA, prB } = taskPairMap.get(task.id)!;
          pairMatrix.push({
            prA,
            prB,
            status: { state: 'skipped', reason: 'time_budget_exceeded' },
          });
        }
      } else {
        const phase2Results = await coordinator.evaluateBatch(phase2Tasks, deadlineMs);

        for (const task of phase2Tasks) {
          const { prA, prB } = taskPairMap.get(task.id)!;
          const evaluation = phase2Results.get(task.id) ?? {
            status: 'error',
            reason: 'git_fatal',
            stderr: 'No evaluation returned',
          };

          if (evaluation.status === 'timeout') {
            partial = true;
            pairMatrix.push({
              prA,
              prB,
              status: { state: 'skipped', reason: 'time_budget_exceeded' },
            });
            continue;
          }

          pairMatrix.push({
            prA,
            prB,
            status: { state: 'evaluated', evaluation },
          });

          // Check subsumption: if clean and result tree equals treeB or treeA
          if (evaluation.status === 'clean') {
            const mergedTree = evaluation.treeOid;
            const treeA = cleanPRTrees.get(prA)!;
            const treeB = cleanPRTrees.get(prB)!;

            if (mergedTree === treeB && treeA !== treeB) {
              // PR A is subsumed by PR B
              diagnosticsMap.get(prA)?.subsumedByPRs.push(prB);
            } else if (mergedTree === treeA && treeA !== treeB) {
              // PR B is subsumed by PR A
              diagnosticsMap.get(prB)?.subsumedByPRs.push(prA);
            }
          }
        }
      }
    }

    // -------------------------------------------------------------
    // FASE 3: Merge Train Grouping & Cumulative Validation
    // -------------------------------------------------------------
    const grouper = new MergeTrainGrouper(this.runner, this.sandbox, {
      timeoutMs: this.options.timeBudgetMs,
      executionMode,
      verifyWithRealCommitChain: this.options.verifyWithRealCommitChain,
      concurrency,
      deadlineMs,
      now,
      onBudgetExceeded: () => {
        partial = true;
      },
    });
    const prModifiedFiles = new Map<number, string[]>();
    for (const [prNum, prof] of profiles.entries()) {
      prModifiedFiles.set(prNum, prof.modifiedFiles);
    }
    const prHeadShas = new Map<number, string>();
    for (const pr of prs) {
      prHeadShas.set(pr.number, pr.headSha);
    }

    const mergeCandidateNumbers = cleanPrNumbers.filter((n) => {
      const diag = diagnosticsMap.get(n);
      return diag && !diag.isNoOp;
    });

    if (mergeCandidateNumbers.length > 0 && isBudgetExceeded()) {
      partial = true;
    }

    const mergeTrains = await grouper.computeMergeTrains({
      baseRefName,
      baseSha,
      baseTreeOid,
      prNumbers: mergeCandidateNumbers,
      prTrees: cleanPRTrees,
      prHeadShas,
      prModifiedFiles,
      pairMatrix,
    });

    if (mergeCandidateNumbers.length > 0 && isBudgetExceeded()) {
      partial = true;
    }

    return {
      baseRefName,
      baseSha,
      baseTreeOid,
      diagnostics: Array.from(diagnosticsMap.values()),
      pairMatrix,
      mergeTrains,
      partial,
    };
  }
}
