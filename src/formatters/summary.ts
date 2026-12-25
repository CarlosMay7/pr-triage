import { conflictFiles, describeFailure } from '../core/evaluation.js';
import type { MergeQueueCheckReport } from '../merge-queue.js';
import type { BaseBranchReport, SkippedPr, SkipReason } from '../types.js';

export interface PairConflict {
  /** e.g. '#1 vs #2' */
  prs: string;
  files: string[];
  categories: string[];
}

export interface BaseSummary {
  total: number;
  clean: number;
  conflicts: number;
  noOp: number;
  /** Merges into the base that gave no result. */
  failed: number;
  stale: number;
  crossConflicts: PairConflict[];
  /** Conflicts only in files that match `ignoreHotFiles`. */
  ignoredConflicts: PairConflict[];
  failedPairs: Array<{ prA: number; prB: number; reason: string }>;
}

export function summarize({ diagnostics, pairMatrix }: BaseBranchReport, versus = 'vs'): BaseSummary {
  const summary: BaseSummary = {
    total: diagnostics.length,
    clean: diagnostics.filter((d) => d.baseEvaluation.status === 'clean' && !d.isNoOp).length,
    conflicts: diagnostics.filter((d) => d.baseEvaluation.status === 'conflict').length,
    noOp: diagnostics.filter((d) => d.isNoOp).length,
    failed: diagnostics.filter((d) => describeFailure(d.baseEvaluation)).length,
    stale: diagnostics.filter((d) => d.isStale).length,
    crossConflicts: [],
    ignoredConflicts: [],
    failedPairs: [],
  };
  for (const { prA, prB, status } of pairMatrix) {
    if (status.state !== 'evaluated') continue;
    const { evaluation, onlyIgnoredFiles, onlyInThisOrder } = status;
    if (evaluation.status === 'conflict') {
      const prs = `#${prA} ${versus} #${prB}${onlyInThisOrder ? ` (only if #${prA} lands first)` : ''}`;
      const categories = [...new Set(evaluation.conflicts.map((c) => c.category))];
      const list = onlyIgnoredFiles ? summary.ignoredConflicts : summary.crossConflicts;
      list.push({ prs, files: conflictFiles(evaluation), categories });
    } else if (evaluation.status !== 'clean') {
      summary.failedPairs.push({ prA, prB, reason: describeFailure(evaluation)! });
    }
  }
  return summary;
}

const SKIP_TEXT: Record<SkipReason, string> = {
  timeout: 'merging into the base branch took too long',
  evaluation_error: 'git failed on a merge, so a conflict may be missing',
  time_budget_exceeded: 'some comparisons, trains or labels are missing, for lack of time',
  mega_pr: 'not compared with the others, because of the maximum number of files per pull request',
  base_not_found: 'the base branch does not exist',
};

/** One line per reason, e.g. "#1, #2: the base branch does not exist". */
export function describeSkipped(skippedPRs: SkippedPr[]): string[] {
  const byReason = new Map<SkipReason, number[]>();
  for (const { prNumber, reason } of skippedPRs) byReason.set(reason, [...(byReason.get(reason) ?? []), prNumber]);
  return [...byReason].map(([reason, prs]) => `${prs.map((n) => `#${n}`).join(', ')}: ${SKIP_TEXT[reason]}`);
}

/** What the reader of a merge queue check should know besides the verdict. */
export function describeQueueNotes(report: MergeQueueCheckReport): string[] {
  const pr = `PR #${report.candidate.prNumber}`;
  const notes: string[] = [];
  if (!report.queueEnabled) notes.push(`"${report.branch}" has no merge queue: ${pr} was only checked against the branch.`);
  if (report.alreadyInQueue) notes.push(`${pr} is already in the queue: only the pull requests ahead of it count.`);
  if (report.candidateIsNoOp) notes.push(`${pr} changes nothing in "${report.branch}".`);
  return [...notes, ...report.warnings];
}

/** 'git version 2.52.0' -> 'Git 2.52.0' */
export function gitName(gitVersion: string): string {
  return gitVersion.replace(/^git version /i, 'Git ');
}
