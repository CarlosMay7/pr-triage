import {
  BaseBranchReport,
  PairRecord,
  PRDiagnostics,
  PRPathProfile,
  PullRequestRef,
} from '../types.js';
import { GitExecutionMode, GitRunner } from './git-runner.js';
import { GitSandbox } from './git-sandbox.js';
import { assertValidGitRef, BatchMergeCoordinator, MergeTask } from './batch-merge.js';
import { PathPruner, PrunerOptions } from './pruner.js';

import { MergeTrainGrouper } from './train-grouper.js';

export interface AnalyzerOptions extends PrunerOptions {
  upstreamRepo: string;
  staleThreshold?: number;
  timeBudgetMs?: number;
  executionMode?: GitExecutionMode;
  verifyWithRealCommitChain?: boolean;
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
    };
  }

  /**
   * Runs Phase 1 (Base evaluation) and Phase 2 (Pairwise cross-evaluation)
   * for all open PRs targeting a specific base branch.
   */
  public async analyzeBase(
    baseRefName: string,
    prs: PullRequestRef[]
  ): Promise<BaseBranchReport> {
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
    });

    // Omit `base` so git merge-tree computes the true merge-base(baseSha, pr.headSha).
    const phase1Tasks: MergeTask[] = prs.map((pr) => ({
      id: `p1-${pr.number}`,
      branchA: baseSha,
      branchB: pr.headSha,
    }));

    const phase1Results = await coordinator.evaluateBatch(phase1Tasks);

    const diagnosticsMap = new Map<number, PRDiagnostics>();
    const cleanPRTrees = new Map<number, string>(); // prNumber -> treeOid

    for (const pr of prs) {
      const evaluation = phase1Results.get(`p1-${pr.number}`) ?? {
        status: 'error',
        reason: 'git_fatal',
        stderr: 'No evaluation returned',
      };

      let isNoOp = false;
      let commitsAhead = 0;
      let commitsBehind = 0;

      if (evaluation.status === 'clean') {
        cleanPRTrees.set(pr.number, evaluation.treeOid);
        oidLabels.set(evaluation.treeOid, `#${pr.number} (${pr.headRefName})`);
        isNoOp = evaluation.treeOid === baseTreeOid;
      }

      // Compute behind/ahead counts for all PRs (including conflicting ones)
      const revList = await this.runner.exec([
        'rev-list',
        '--left-right',
        '--count',
        `${baseSha}...${pr.headSha}`,
      ]);
      if (revList.exitCode === 0) {
        const parts = revList.stdout.trim().split(/\s+/);
        if (parts.length === 2) {
          commitsBehind = parseInt(parts[0], 10) || 0;
          commitsAhead = parseInt(parts[1], 10) || 0;
        }
      }

      // Stale CI detection (RFC §1.3 & §6):
      // Prefer CI metadata when present; fall back to commit distance from base.
      let isStale = commitsBehind > this.options.staleThreshold;
      if (pr.lastCiCommitSha && pr.lastCiCommitSha !== pr.headSha) {
        isStale = true;
      } else if (pr.lastCiBaseSha) {
        const ciRevList = await this.runner.exec([
          'rev-list',
          '--count',
          `${pr.lastCiBaseSha}..${baseSha}`,
        ]);
        if (ciRevList.exitCode === 0) {
          const ciBehind = parseInt(ciRevList.stdout.trim(), 10);
          if (!Number.isNaN(ciBehind)) {
            isStale = ciBehind > this.options.staleThreshold;
          }
        }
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

    // 3. Ancestry includes (only between PRs targeting the same base branch,
    //    excluding stacked parent relationships; evaluate each pair once)
    for (let i = 0; i < prs.length; i++) {
      const prA = prs[i];
      if (!cleanPRTrees.has(prA.number)) continue;
      for (let j = i + 1; j < prs.length; j++) {
        const prB = prs[j];
        if (!cleanPRTrees.has(prB.number)) continue;
        if (prA.baseRefName !== prB.baseRefName) continue;
        if (prA.headSha === prB.headSha) continue;

        const mbRes = await this.runner.exec(['merge-base', prA.headSha, prB.headSha]);
        if (mbRes.exitCode !== 0) continue;
        const mb = mbRes.stdout.trim();

        const diagA = diagnosticsMap.get(prA.number)!;
        const diagB = diagnosticsMap.get(prB.number)!;

        if (mb === prB.headSha && diagA.stackedOnPR !== prB.number) {
          diagA.includesCommitsOfPRs.push(prB.number);
        } else if (mb === prA.headSha && diagB.stackedOnPR !== prA.number) {
          diagB.includesCommitsOfPRs.push(prA.number);
        }
      }
    }

    // -------------------------------------------------------------
    // FASE 2: Pairwise Cross-Evaluation
    // -------------------------------------------------------------
    const cleanPrNumbers = Array.from(cleanPRTrees.keys()).sort((a, b) => a - b);
    const pairMatrix: PairRecord[] = [];

    // Build profiles for clean PRs
    const profiles = new Map<number, PRPathProfile>();
    for (const prNum of cleanPrNumbers) {
      const treeOid = cleanPRTrees.get(prNum)!;
      const profile = await this.pruner.buildProfile(prNum, baseTreeOid, treeOid);
      profiles.set(prNum, profile);
    }

    const useFallback = executionMode === 'commit-tree-fallback-2.40+';
    const syntheticCommitByTree = new Map<string, string>();
    const getOrCreateSyntheticCommit = async (
      treeOid: string,
      prNumber?: number
    ): Promise<string> => {
      const existing = syntheticCommitByTree.get(treeOid);
      if (existing) return existing;
      const commitSha = await this.runner.commitTree(treeOid, [baseSha], 'triage-proj');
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
        const profA = profiles.get(prA)!;
        const profB = profiles.get(prB)!;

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

        // Candidate pair -> evaluate with merge-tree
        const taskId = `p2-${prA}-${prB}`;
        const treeA = cleanPRTrees.get(prA)!;
        const treeB = cleanPRTrees.get(prB)!;

        if (useFallback) {
          const commitA = await getOrCreateSyntheticCommit(treeA, prA);
          const commitB = await getOrCreateSyntheticCommit(treeB, prB);
          phase2Tasks.push({
            id: taskId,
            base: baseSha,
            branchA: commitA,
            branchB: commitB,
          });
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
      const phase2Results = await coordinator.evaluateBatch(phase2Tasks);

      for (const task of phase2Tasks) {
        const { prA, prB } = taskPairMap.get(task.id)!;
        const evaluation = phase2Results.get(task.id) ?? {
          status: 'error',
          reason: 'git_fatal',
          stderr: 'No evaluation returned',
        };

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

    // -------------------------------------------------------------
    // FASE 3: Merge Train Grouping & Cumulative Validation
    // -------------------------------------------------------------
    const grouper = new MergeTrainGrouper(this.runner, this.sandbox, {
      timeoutMs: this.options.timeBudgetMs,
      executionMode,
      verifyWithRealCommitChain: this.options.verifyWithRealCommitChain,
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

    return {
      baseRefName,
      baseSha,
      baseTreeOid,
      diagnostics: Array.from(diagnosticsMap.values()),
      pairMatrix,
      mergeTrains,
    };
  }
}
