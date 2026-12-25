import type {
  BaseBranchReport,
  MergeMethod,
  PairRecord,
  PRDiagnostics,
  PullRequestRef,
  SkippedPr,
  SkipReason,
} from '../types.js';
import { BatchMergeCoordinator, getDefaultConcurrency } from './batch-merge.js';
import type { Budget } from './budget.js';
import { mapWithConcurrency } from './concurrency.js';
import { conflictFiles, isInconclusive } from './evaluation.js';
import type { GitRunner } from './git-runner.js';
import type { GitSandbox } from './git-sandbox.js';
import { compileHotFiles } from './hot-files.js';
import { landPullRequest } from './landing.js';
import { buildPathProfile, canInteract, type PathProfile } from './pruner.js';
import { linkRelatedPrs } from './relationships.js';
import { groupIntoTrains } from './train-grouper.js';

export const DEFAULT_STALE_THRESHOLD = 10;
export const DEFAULT_MAX_FILES_PER_PR = 500;

export interface AnalyzerOptions {
  upstreamRepo: string;
  mergeMethod?: MergeMethod;
  /** Commits behind the base before a PR is marked stale. */
  staleThreshold?: number;
  /** PRs that change more files are not compared with the others. */
  maxFilesPerPR?: number;
  /** Globs of files whose conflicts are listed apart (lockfiles, changelogs). */
  ignoreHotFiles?: string[];
  concurrency?: number;
}

export interface BaseBranch {
  refName: string;
  sha: string;
  treeOid: string;
}

/** A PR that merges cleanly into the base and changes something. */
interface LandablePr {
  number: number;
  label: string;
  headSha: string;
  treeOid: string;
  /** Undefined when there was no time to read it. */
  profile?: PathProfile;
}

/** What the phases of the analysis of one base branch share. */
interface BaseContext {
  base: BaseBranch;
  budget: Budget;
  coordinator: BatchMergeCoordinator;
  skipped: SkippedPrs;
}

export class TriageAnalyzer {
  private readonly concurrency: number;
  private readonly mergeMethod: MergeMethod;
  private readonly isHotFile: (file: string) => boolean;

  constructor(
    private readonly runner: GitRunner,
    private readonly sandbox: GitSandbox,
    private readonly options: AnalyzerOptions
  ) {
    this.concurrency = options.concurrency ?? getDefaultConcurrency();
    this.mergeMethod = options.mergeMethod ?? 'merge';
    this.isHotFile = compileHotFiles(options.ignoreHotFiles ?? []);
  }

  /**
   * Analyses the PRs that target one base branch: each one alone, then the pairs that could interact, and
   * finally the trains.
   *
   * @param openPrs every open PR, also those of other base branches
   */
  public async analyzeBase(
    base: BaseBranch,
    prs: PullRequestRef[],
    openPrs: readonly PullRequestRef[],
    budget: Budget
  ): Promise<BaseBranchReport> {
    const { runner, sandbox, concurrency, mergeMethod } = this;
    const coordinator = new BatchMergeCoordinator({ sandbox, attributesFrom: base.sha, concurrency, now: budget.now });
    const skipped = new SkippedPrs();
    const context: BaseContext = { base, budget, coordinator, skipped };

    const diagnostics = await this.diagnose(context, prs);
    const { upstreamRepo } = this.options;
    await linkRelatedPrs(runner, budget, { diagnostics, openPrs, baseSha: base.sha, upstreamRepo, concurrency });

    // A PR that changes nothing should be closed, not merged, so it is left out from here on
    const landable = await this.readProfiles(context, diagnostics);
    const { pairs, prunedPairCount } = await this.evaluatePairs(context, landable);
    linkSubsumedPrs(diagnostics, pairs);

    const drafts = new Set(diagnostics.filter((d) => d.isDraft).map((d) => d.prNumber));
    const { trains, unplaced } = await groupIntoTrains(runner, coordinator, budget, {
      prs: landable.filter((pr) => !drafts.has(pr.number)), // GitHub does not merge drafts
      pairs,
      baseSha: base.sha,
      mergeMethod,
    });
    skipped.add('time_budget_exceeded', ...unplaced);

    return {
      baseRefName: base.refName,
      baseSha: base.sha,
      baseTreeOid: base.treeOid,
      diagnostics,
      pairMatrix: pairs,
      prunedPairCount,
      mergeTrains: trains,
      partial: budget.partial || skipped.list.some((s) => s.reason !== 'mega_pr'),
      skippedPRs: skipped.list,
    };
  }

  /** Merges every PR into the base. */
  private async diagnose(
    { base, budget, coordinator, skipped }: BaseContext,
    prs: PullRequestRef[]
  ): Promise<PRDiagnostics[]> {
    const { staleThreshold = DEFAULT_STALE_THRESHOLD } = this.options;
    const tasks = prs.map((pr) => {
      const labels: [string, string] = [base.refName, labelOf(pr.number, pr.headRefName)];
      return { id: `${pr.number}`, ours: base.sha, theirs: pr.headSha, labels };
    });
    const evaluations = await coordinator.evaluateBatch(tasks, budget.phaseDeadline(0.5));

    return mapWithConcurrency(prs, this.concurrency, async (pr) => {
      const baseEvaluation = evaluations.get(`${pr.number}`)!;
      if (baseEvaluation.status === 'timeout') skipped.add('timeout', pr.number);
      else if (isInconclusive(baseEvaluation)) skipped.add('evaluation_error', pr.number);

      const args = ['rev-list', '--left-right', '--count', `${base.sha}...${pr.headSha}`];
      const res = await budget.run((timeout) => this.runner.exec(args, { timeout }));
      const [behind, ahead] = res?.exitCode === 0 ? res.stdout.trim().split('\t').map(Number) : [null, null];
      return {
        prNumber: pr.number,
        title: pr.title,
        author: pr.author,
        headRepo: pr.headRepo,
        headRefName: pr.headRefName,
        baseRefName: pr.baseRefName,
        headSha: pr.headSha,
        isDraft: pr.draft,
        baseEvaluation,
        isNoOp: baseEvaluation.status === 'clean' && baseEvaluation.treeOid === base.treeOid,
        includesCommitsOfPRs: [],
        subsumedByPRs: [],
        identicalTreePRs: [],
        commitsBehindBase: behind,
        commitsAheadOfBase: ahead,
        isStale: behind !== null && behind > staleThreshold,
      };
    });
  }

  /** The PRs that can land, by number, with the paths that decide which ones are compared. */
  private readProfiles({ base, budget }: BaseContext, diagnostics: PRDiagnostics[]): Promise<LandablePr[]> {
    const landable = diagnostics.filter((d) => d.baseEvaluation.status === 'clean' && !d.isNoOp);
    landable.sort((a, b) => a.prNumber - b.prNumber);
    return mapWithConcurrency(landable, this.concurrency, async (diag) => {
      const { treeOid } = diag.baseEvaluation as { treeOid: string };
      const branches: [string, string] | undefined =
        diag.commitsBehindBase === 0 ? undefined : [base.sha, diag.headSha];
      return {
        number: diag.prNumber,
        label: labelOf(diag.prNumber, diag.headRefName),
        headSha: diag.headSha,
        treeOid,
        profile: await budget.run((timeout) =>
          buildPathProfile(this.runner, [base.treeOid, treeOid], branches, timeout)
        ),
      };
    });
  }

  /** Lands the lower-numbered PR of each pair on the base and merges the other one after it. */
  private async evaluatePairs(
    { base, budget, coordinator, skipped }: BaseContext,
    prs: LandablePr[]
  ): Promise<{ pairs: PairRecord[]; prunedPairCount: number }> {
    const { maxFilesPerPR = DEFAULT_MAX_FILES_PER_PR } = this.options;
    const megaPrs = new Set(prs.filter((pr) => pr.profile && pr.profile.changedFiles.size > maxFilesPerPR));
    skipped.add('mega_pr', ...[...megaPrs].map((pr) => pr.number));

    const pairs: PairRecord[] = [];
    const candidates: Array<[LandablePr, LandablePr]> = [];
    let prunedPairCount = 0;
    const skipForTime = (prA: number, prB: number): void => {
      budget.markExceeded();
      skipped.add('time_budget_exceeded', prA, prB);
      pairs.push({ prA, prB, status: { state: 'skipped', reason: 'time_budget_exceeded' } });
    };

    for (let i = 0; i < prs.length; i++) {
      for (let j = i + 1; j < prs.length; j++) {
        const [a, b] = [prs[i], prs[j]];
        if (!a.profile || !b.profile) skipForTime(a.number, b.number);
        else if (megaPrs.has(a) || megaPrs.has(b)) {
          pairs.push({ prA: a.number, prB: b.number, status: { state: 'skipped', reason: 'mega_pr' } });
        } else if (canInteract(a.profile, b.profile)) candidates.push([a, b]);
        else prunedPairCount += 1;
      }
    }

    const landed = new Map<LandablePr, string>();
    await mapWithConcurrency([...new Set(candidates.map(([a]) => a))], this.concurrency, async (pr) => {
      const landing = { onto: base.sha, head: pr.headSha, treeOid: pr.treeOid, prNumber: pr.number };
      const commit = await budget.run((timeout) => landPullRequest(this.runner, this.mergeMethod, landing, timeout));
      if (commit) landed.set(pr, commit);
    });

    const tasks = candidates.flatMap(([a, b]) => {
      const ours = landed.get(a);
      const labels: [string, string] = [a.label, b.label];
      return ours ? [{ id: `${a.number}-${b.number}`, ours, theirs: b.headSha, labels }] : [];
    });
    const evaluations = await coordinator.evaluateBatch(tasks, budget.phaseDeadline(0.7));
    for (const [{ number: prA }, { number: prB }] of candidates) {
      const evaluation = evaluations.get(`${prA}-${prB}`);
      if (!evaluation || evaluation.status === 'timeout') {
        skipForTime(prA, prB);
        continue;
      }
      if (evaluation.status === 'error') skipped.add('evaluation_error', prA, prB);
      const files = conflictFiles(evaluation);
      const onlyIgnoredFiles = files.length > 0 && files.every(this.isHotFile);
      pairs.push({ prA, prB, status: { state: 'evaluated', evaluation, ...(onlyIgnoredFiles && { onlyIgnoredFiles }) } });
    }
    return { pairs, prunedPairCount };
  }
}

function labelOf(prNumber: number, headRefName: string): string {
  return `#${prNumber} (${headRefName})`;
}

/** A PR is subsumed by another one when it adds nothing to it: together they give the same tree as the other alone. */
function linkSubsumedPrs(diagnostics: PRDiagnostics[], pairs: PairRecord[]): void {
  const byNumber = new Map(diagnostics.map((d) => [d.prNumber, d]));
  const treeOf = ({ baseEvaluation }: PRDiagnostics) => baseEvaluation.status === 'clean' && baseEvaluation.treeOid;
  for (const { prA, prB, status } of pairs) {
    if (status.state !== 'evaluated' || status.evaluation.status !== 'clean') continue;
    const [a, b] = [byNumber.get(prA)!, byNumber.get(prB)!];
    const together = status.evaluation.treeOid;
    if (treeOf(a) === treeOf(b)) continue; // they are identical, which is reported apart
    if (together === treeOf(b)) a.subsumedByPRs.push(prB);
    else if (together === treeOf(a)) b.subsumedByPRs.push(prA);
  }
}

/** PRs that were left out of something, with each reason once per PR. */
class SkippedPrs {
  public readonly list: SkippedPr[] = [];
  private readonly seen = new Set<string>();

  public add(reason: SkipReason, ...prNumbers: number[]): void {
    for (const prNumber of prNumbers) {
      const key = `${prNumber}:${reason}`;
      if (this.seen.has(key)) continue;
      this.seen.add(key);
      this.list.push({ prNumber, reason });
    }
  }
}
