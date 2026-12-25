import type { MergeEvaluation, MergeMethod, SkippedPr, SkipReason } from '../types.js';
import type { BatchMergeCoordinator } from './batch-merge.js';
import type { Budget } from './budget.js';
import { isInconclusive } from './evaluation.js';
import type { GitRunner } from './git-runner.js';

export interface BaseBranch {
  refName: string;
  sha: string;
  treeOid: string;
}

/** What the phases of the analysis of one base branch share. */
export interface AnalysisContext {
  base: BaseBranch;
  mergeMethod: MergeMethod;
  runner: GitRunner;
  coordinator: BatchMergeCoordinator;
  concurrency: number;
  budget: Budget;
  /** Every phase adds here what it could not do. */
  skipped: SkippedPrs;
}

/** PRs that were left out of something, with each reason once per PR. */
export class SkippedPrs {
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

  /** Adds the PRs of a merge if it gave no result. */
  public addFailure(evaluation: MergeEvaluation, ...prNumbers: number[]): void {
    if (evaluation.status === 'timeout') this.add('time_budget_exceeded', ...prNumbers);
    else if (isInconclusive(evaluation)) this.add('evaluation_error', ...prNumbers);
  }
}
