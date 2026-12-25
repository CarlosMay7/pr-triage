import { conflictFiles, describeFailure, listFiles } from '../core/evaluation.js';
import type { MergeQueueCheckReport, QueueVerdict } from '../merge-queue.js';
import type { MergeEvaluation, PRDiagnostics, TriageReport } from '../types.js';
import { describeQueueNotes, describeSkipped, gitName, summarize } from './summary.js';
import { plain, plural } from './text.js';

const DOUBLE_LINE = '='.repeat(65);
const LINE = '-'.repeat(65);

export function formatTriageConsole(report: TriageReport): string {
  const lines = [
    DOUBLE_LINE,
    `🚦 PR TRIAGE: ${plain(report.repo)}`,
    `   ${plain(gitName(report.gitVersion))} | Merge method: ${report.mergeMethod} | Time: ${report.executionTimeMs}ms`,
    DOUBLE_LINE,
    '',
  ];
  if (report.partial) lines.push('  [PARTIAL] Some results are missing.');
  for (const skipped of describeSkipped(report.skippedPRs)) lines.push(`  [SKIPPED] ${skipped}`);
  for (const warning of report.warnings) lines.push(`  [WARNING] ${plain(warning)}`);
  if (lines.at(-1) !== '') lines.push('');

  const bases = Object.values(report.reportsByBase);
  if (bases.length === 0) lines.push('No open pull requests to analyze.');

  for (const base of bases) {
    const { crossConflicts, ignoredConflicts, failedPairs } = summarize(base);
    lines.push(`Target Base: ${plain(base.baseRefName)} (${base.baseSha.slice(0, 8)})`, LINE);

    for (const diag of base.diagnostics) {
      const labels = describeLabels(diag);
      const status = tag(diag.isNoOp ? 'no-op' : diag.baseEvaluation.status);
      const title = `#${diag.prNumber} "${plain(diag.title)}" by @${plain(diag.author ?? 'ghost')}`;
      lines.push(`  ${status} ${title}${labels.length > 0 ? ` [${labels.join(', ')}]` : ''}`);
      const detail = describeResult(diag.baseEvaluation);
      if (detail) lines.push(`             ${detail}`);
    }
    lines.push('');

    if (crossConflicts.length + ignoredConflicts.length + failedPairs.length > 0) {
      lines.push('  💥 Cross-PR Conflicts:');
      for (const { prA, prB, files } of crossConflicts) {
        lines.push(`     #${prA} vs #${prB} -> ${listFiles(files, plain)}`);
      }
      for (const { prA, prB, reason } of failedPairs) {
        lines.push(`     #${prA} vs #${prB} could not be compared: ${plain(reason)}`);
      }
      if (ignoredConflicts.length > 0) {
        const pairs = ignoredConflicts.map(({ prA, prB }) => `#${prA} vs #${prB}`).join(', ');
        lines.push(`     Only in ignored files: ${pairs}`);
      }
      lines.push('');
    }

    if (base.mergeTrains.length > 0) {
      lines.push('  🚂 Candidate Merge Trains:');
      for (const [i, train] of base.mergeTrains.entries()) {
        const prs = train.orderedPrNumbers.map((n) => `#${n}`).join(' -> ');
        lines.push(`     ${i + 1}. ${prs} (${plural(train.touchedFilesCount, 'file')})`);
      }
      lines.push('');
    }
  }
  return lines.join('\n').trimEnd();
}

const VERDICT: Record<QueueVerdict, string> = {
  ready: 'READY TO ENQUEUE',
  blocked: 'BLOCKED',
  unknown: 'UNKNOWN (something could not be evaluated)',
};

export function formatMergeQueueConsole(report: MergeQueueCheckReport): string {
  const { candidate, queueEntries } = report;
  const lines = [
    DOUBLE_LINE,
    `🚦 MERGE QUEUE CHECK: ${plain(report.repo)} (${plain(report.branch)})`,
    `   Candidate: #${candidate.number} "${plain(candidate.title)}" (${candidate.headSha.slice(0, 8)})`,
    `   Verdict:   ${VERDICT[report.verdict]}`,
    `   ${plain(gitName(report.gitVersion))} | Merge method: ${report.mergeMethod} | Time: ${report.executionTimeMs}ms`,
    DOUBLE_LINE,
    '',
  ];
  for (const reason of report.reasons) lines.push(`  - ${plain(reason)}`);
  if (report.reasons.length > 0) lines.push('');
  for (const note of describeQueueNotes(report)) lines.push(`  [INFO] ${plain(note)}`);
  if (lines.at(-1) !== '') lines.push('');

  const step = (name: string, evaluation: MergeEvaluation): void => {
    lines.push(`  ${tag(evaluation.status)} ${name}`);
    const detail = describeResult(evaluation);
    if (detail) lines.push(`             ${detail}`);
  };
  step(`#${candidate.number} into ${plain(report.branch)} (${report.baseSha.slice(0, 8)})`, report.baseEvaluation);
  for (const entry of queueEntries) {
    step(`Queue ${entry.position}: #${entry.prNumber} "${plain(entry.title)}"`, entry.evaluation);
    if (entry.conflictsWithCandidate.length > 0) {
      lines.push(`             conflicts with #${candidate.number} in ${listFiles(entry.conflictsWithCandidate, plain)}`);
    }
  }
  if (report.queueEvaluation) step(`#${candidate.number} after the queue`, report.queueEvaluation);
  return lines.join('\n');
}

function tag(status: string): string {
  return `[${status.toUpperCase()}]`.padEnd(10);
}

/** Files in conflict, or why there is no result. */
function describeResult(evaluation: MergeEvaluation): string {
  return listFiles(conflictFiles(evaluation), plain) || plain(describeFailure(evaluation) ?? '');
}

function describeLabels(diag: PRDiagnostics): string[] {
  const refs = (prs: number[]) => prs.map((n) => `#${n}`).join(',');
  const labels: string[] = [];
  if (diag.isDraft) labels.push('draft');
  if (diag.isStale) labels.push(`stale(-${diag.commitsBehindBase})`);
  if (diag.stackedOnPR) labels.push(`stacked(#${diag.stackedOnPR})`);
  if (diag.identicalTreePRs.length > 0) labels.push(`dup(${refs(diag.identicalTreePRs)})`);
  if (diag.includesCommitsOfPRs.length > 0) labels.push(`includes(${refs(diag.includesCommitsOfPRs)})`);
  if (diag.subsumedByPRs.length > 0) labels.push(`subsumed(${refs(diag.subsumedByPRs)})`);
  return labels;
}
