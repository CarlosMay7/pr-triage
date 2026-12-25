import {
  BaseBranchReport,
  MergeEvaluation,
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

import { Budget } from './budget.js';
import { mapWithConcurrency } from './concurrency.js';
import { MergeRefs } from './merge-refs.js';
import { linkRelatedPrs } from './relationships.js';
import { MergeTrainGrouper } from './train-grouper.js';

const NO_EVALUATION: MergeEvaluation = {
  status: 'error',
  reason: 'git_fatal',
  stderr: 'No evaluation returned',
};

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

    const { concurrency, now, timeBudgetMs, staleThreshold, upstreamRepo } = this.options;
    const deadlineMs = now() + timeBudgetMs;
    const budget = new Budget({ deadlineMs, now });

    // Human labels for the OIDs that show up in conflict messages
    const oidLabels = new Map(prs.map((pr) => [pr.headSha, `#${pr.number} (${pr.headRefName})`]));
    const coordinator = new BatchMergeCoordinator({
      cwd: this.sandbox.repoDir,
      sandbox: this.sandbox,
      oidLabels,
      timeoutMs: timeBudgetMs,
      concurrency,
      deadlineMs,
      now,
    });

    // PHASE 1: every PR against the base (no `base`, so git computes the true merge-base)
    const phase1 = await coordinator.evaluateBatch(
      prs.map((pr) => ({ id: `p1-${pr.number}`, branchA: baseSha, branchB: pr.headSha })),
      deadlineMs
    );
    if ([...phase1.values()].some((e) => e.status === 'timeout')) budget.markExceeded();

    const counts = await mapWithConcurrency(prs, concurrency, async (pr) => {
      const res = await budget.run((timeout) =>
        this.runner.exec(['rev-list', '--left-right', '--count', `${baseSha}...${pr.headSha}`], { timeout })
      );
      const m = res?.exitCode === 0 ? /^(\d+)\s+(\d+)/.exec(res.stdout) : null;
      return m && { behind: Number(m[1]), ahead: Number(m[2]) };
    });
    const ciBehind = await this.countCommitsSinceCiBase(prs, baseSha, budget);

    const diagnosticsMap = new Map<number, PRDiagnostics>();
    const cleanPRTrees = new Map<number, string>(); // prNumber -> treeOid
    prs.forEach((pr, idx) => {
      const evaluation = phase1.get(`p1-${pr.number}`) ?? NO_EVALUATION;
      if (evaluation.status === 'clean') {
        cleanPRTrees.set(pr.number, evaluation.treeOid);
        oidLabels.set(evaluation.treeOid, `#${pr.number} (${pr.headRefName})`);
      }
      const behind = counts[idx]?.behind ?? 0;
      diagnosticsMap.set(pr.number, {
        prNumber: pr.number,
        title: pr.title,
        author: pr.author,
        headRepo: pr.headRepo,
        headRefName: pr.headRefName,
        baseRefName: pr.baseRefName,
        headSha: pr.headSha,
        baseEvaluation: evaluation,
        isNoOp: evaluation.status === 'clean' && evaluation.treeOid === baseTreeOid,
        includesCommitsOfPRs: [],
        subsumedByPRs: [],
        identicalTreePRs: [],
        commitsBehindBase: behind,
        commitsAheadOfBase: counts[idx]?.ahead ?? 0,
        // Prefer CI metadata when present; fall back to commit distance from base (RFC §1.3 & §6)
        isStale:
          (pr.lastCiCommitSha !== undefined && pr.lastCiCommitSha !== pr.headSha) ||
          (ciBehind.get(pr.lastCiBaseSha ?? '') ?? behind) > staleThreshold,
      });
    });

    await linkRelatedPrs(this.runner, budget, {
      prs,
      diagnostics: diagnosticsMap,
      cleanTrees: cleanPRTrees,
      counted: new Set(prs.filter((_, idx) => counts[idx]).map((pr) => pr.number)),
      baseSha,
      baseTreeOid,
      upstreamRepo,
      concurrency,
    });

    // PHASE 2: every pair of clean PRs that could interact
    const cleanPrNumbers = Array.from(cleanPRTrees.keys()).sort((a, b) => a - b);
    const profiles = await this.buildProfiles(cleanPrNumbers, cleanPRTrees, baseTreeOid, budget);
    const pairMatrix = await this.evaluatePairs({
      cleanPrNumbers,
      cleanPRTrees,
      profiles,
      budget,
      refs: new MergeRefs(this.runner, budget, { mode: executionMode, baseSha, baseTreeOid, oidLabels }),
      evaluate: (tasks) => coordinator.evaluateBatch(tasks, deadlineMs),
    });
    for (const { prA, prB, status } of pairMatrix) {
      if (status.state !== 'evaluated' || status.evaluation.status !== 'clean') continue;
      const [merged, treeA, treeB] = [status.evaluation.treeOid, cleanPRTrees.get(prA), cleanPRTrees.get(prB)];
      if (treeA === treeB) continue;
      if (merged === treeB) diagnosticsMap.get(prA)!.subsumedByPRs.push(prB);
      else if (merged === treeA) diagnosticsMap.get(prB)!.subsumedByPRs.push(prA);
    }

    // PHASE 3: merge trains with cumulative validation
    const candidates = cleanPrNumbers.filter((n) => !diagnosticsMap.get(n)!.isNoOp);
    const grouper = new MergeTrainGrouper(this.runner, this.sandbox, {
      timeoutMs: timeBudgetMs,
      executionMode,
      verifyWithRealCommitChain: this.options.verifyWithRealCommitChain,
      concurrency,
      deadlineMs,
      now,
      onBudgetExceeded: () => budget.markExceeded(),
    });
    const mergeTrains = await grouper.computeMergeTrains({
      baseRefName,
      baseSha,
      baseTreeOid,
      prNumbers: candidates,
      prTrees: cleanPRTrees,
      prHeadShas: new Map(prs.map((pr) => [pr.number, pr.headSha])),
      prModifiedFiles: new Map([...profiles].map(([n, p]) => [n, p.modifiedFiles])),
      pairMatrix,
    });
    if (candidates.length > 0 && budget.exceeded()) budget.markExceeded();

    return {
      baseRefName,
      baseSha,
      baseTreeOid,
      diagnostics: Array.from(diagnosticsMap.values()),
      pairMatrix,
      mergeTrains,
      partial: budget.partial,
    };
  }

  /** Commits the base has gained since the base each PR's last CI run used, one `rev-list` per distinct CI base. */
  private async countCommitsSinceCiBase(
    prs: PullRequestRef[],
    baseSha: string,
    budget: Budget
  ): Promise<Map<string, number>> {
    const result = new Map<string, number>();
    const shas = new Set(prs.flatMap((pr) => pr.lastCiBaseSha ?? []));
    await mapWithConcurrency([...shas], this.options.concurrency, async (sha) => {
      const res = await budget.run((timeout) =>
        this.runner.exec(['rev-list', '--count', `${sha}..${baseSha}`], { timeout })
      );
      if (res?.exitCode === 0) result.set(sha, Number(res.stdout));
    });
    return result;
  }

  private async buildProfiles(
    prNumbers: number[],
    trees: Map<number, string>,
    baseTreeOid: string,
    budget: Budget
  ): Promise<Map<number, PRPathProfile>> {
    const profiles = new Map<number, PRPathProfile>();
    if (prNumbers.length > 1) {
      // Warm the base directory counts once before the parallel diff-trees
      await budget.run(() => this.pruner.getBaseDirCounts(baseTreeOid));
    }
    await mapWithConcurrency(prNumbers, this.options.concurrency, async (n) => {
      const profile = await budget.run(() => this.pruner.buildProfile(n, baseTreeOid, trees.get(n)!));
      if (profile) profiles.set(n, profile);
    });
    return profiles;
  }

  private async evaluatePairs(input: {
    cleanPrNumbers: number[];
    cleanPRTrees: Map<number, string>;
    profiles: Map<number, PRPathProfile>;
    budget: Budget;
    refs: MergeRefs;
    evaluate: (tasks: MergeTask[]) => Promise<Map<string, MergeEvaluation>>;
  }): Promise<PairRecord[]> {
    const { cleanPrNumbers, cleanPRTrees, profiles, budget, refs, evaluate } = input;
    const records: PairRecord[] = [];
    const queued: Array<{ prA: number; prB: number; task: MergeTask }> = [];
    const skip = (prA: number, prB: number, reason: 'mega_pr' | 'time_budget_exceeded') =>
      records.push({ prA, prB, status: { state: 'skipped', reason } });

    for (let i = 0; i < cleanPrNumbers.length; i++) {
      for (let j = i + 1; j < cleanPrNumbers.length; j++) {
        const [prA, prB] = [cleanPrNumbers[i], cleanPrNumbers[j]];
        const [profA, profB] = [profiles.get(prA), profiles.get(prB)];
        if (!profA || !profB) {
          skip(prA, prB, 'time_budget_exceeded');
          continue;
        }
        const { reason } = this.pruner.evaluatePair(profA, profB);
        if (reason === 'mega_pr') {
          skip(prA, prB, 'mega_pr');
        } else if (reason === 'pruned') {
          records.push({ prA, prB, status: { state: 'pruned' } });
        } else {
          const task = await budget.run(async () => ({
            id: `p2-${prA}-${prB}`,
            base: refs.base,
            branchA: await refs.for(cleanPRTrees.get(prA)!),
            branchB: await refs.for(cleanPRTrees.get(prB)!),
          }));
          if (task) queued.push({ prA, prB, task });
          else skip(prA, prB, 'time_budget_exceeded');
        }
      }
    }

    const results = await evaluate(queued.map((q) => q.task));
    for (const { prA, prB, task } of queued) {
      const evaluation = results.get(task.id) ?? NO_EVALUATION;
      if (evaluation.status === 'timeout') {
        budget.markExceeded();
        skip(prA, prB, 'time_budget_exceeded');
      } else {
        records.push({ prA, prB, status: { state: 'evaluated', evaluation } });
      }
    }
    return records;
  }
}
