import {
  BaseBranchReport,
  MergeEvaluation,
  PairRecord,
  PRDiagnostics,
  PullRequestRef,
} from '../types.js';
import { GitRunner } from './git-runner.js';
import { GitSandbox } from './git-sandbox.js';
import { BatchMergeCoordinator, MergeTask } from './batch-merge.js';
import { PathPruner, PrunerOptions } from './pruner.js';

export interface AnalyzerOptions extends PrunerOptions {
  upstreamRepo: string;
  staleThreshold?: number;
  timeBudgetMs?: number;
}

export class TriageAnalyzer {
  private readonly runner: GitRunner;
  private readonly sandbox: GitSandbox;
  private readonly pruner: PathPruner;
  private readonly options: Required<AnalyzerOptions>;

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
    const { stdout: baseShaRaw } = await this.runner.exec(['rev-parse', baseRefName]);
    const baseSha = baseShaRaw.trim();
    const { stdout: baseTreeOidRaw } = await this.runner.exec(['rev-parse', `${baseSha}^{tree}`]);
    const baseTreeOid = baseTreeOidRaw.trim();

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

    const phase1Tasks: MergeTask[] = prs.map((pr) => ({
      id: `p1-${pr.number}`,
      base: baseSha,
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
        oidLabels.set(evaluation.treeOid, `#${pr.number} (tree)`);
        isNoOp = evaluation.treeOid === baseTreeOid;

        // Compute ahead/behind commits
        try {
          const { stdout: aheadRaw } = await this.runner.exec([
            'rev-list',
            '--count',
            `${baseSha}..${pr.headSha}`,
          ]);
          commitsAhead = parseInt(aheadRaw.trim(), 10) || 0;

          const { stdout: behindRaw } = await this.runner.exec([
            'rev-list',
            '--count',
            `${pr.headSha}..${baseSha}`,
          ]);
          commitsBehind = parseInt(behindRaw.trim(), 10) || 0;
        } catch {
          // Ignore rev-list failures on synthetic commits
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
        isStale: commitsBehind > this.options.staleThreshold,
      });
    }

    // -------------------------------------------------------------
    // Relaciones entre PRs: Stacked, Identical, Ancestry Includes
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

      // 2. Ancestry includes & Identical trees (among clean PRs)
      const treeA = cleanPRTrees.get(pr.number);
      if (treeA) {
        for (const other of prs) {
          if (other.number === pr.number) continue;
          const treeB = cleanPRTrees.get(other.number);

          if (treeB && treeA === treeB && treeA !== baseTreeOid) {
            diag.identicalTreePRs.push(other.number);
          }

          // Check if pr includes other's commits: merge-base(pr, other) === other.headSha
          try {
            const { stdout: mbRaw } = await this.runner.exec([
              'merge-base',
              pr.headSha,
              other.headSha,
            ]);
            const mb = mbRaw.trim();
            if (mb === other.headSha && pr.headSha !== other.headSha) {
              diag.includesCommitsOfPRs.push(other.number);
            }
          } catch {
            // No common ancestor
          }
        }
      }
    }

    // -------------------------------------------------------------
    // FASE 2: Pairwise Cross-Evaluation
    // -------------------------------------------------------------
    const cleanPrNumbers = Array.from(cleanPRTrees.keys()).sort((a, b) => a - b);
    const pairMatrix: PairRecord[] = [];

    // Build profiles for clean PRs
    const profiles = new Map<number, any>();
    for (const prNum of cleanPrNumbers) {
      const treeOid = cleanPRTrees.get(prNum)!;
      const profile = await this.pruner.buildProfile(prNum, baseTreeOid, treeOid);
      profiles.set(prNum, profile);
    }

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

        phase2Tasks.push({
          id: taskId,
          base: baseTreeOid,
          branchA: treeA,
          branchB: treeB,
        });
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

    return {
      baseRefName,
      baseSha,
      baseTreeOid,
      diagnostics: Array.from(diagnosticsMap.values()),
      pairMatrix,
      mergeTrains: [], // Populated by TrainGrouper in Hito 6
    };
  }
}
