import { conflictFiles, describeFailure, listFiles } from '../core/evaluation.js';
import type { MergeQueueCheckReport, QueueVerdict } from '../merge-queue.js';
import type { MergeEvaluation, PRDiagnostics, TriageReport } from '../types.js';
import { describeQueueNotes, describeSkipped, gitName, summarize } from './summary.js';
import { code, markdown, plural } from './text.js';

/** The most important sections go first, because a long report is cut to fit in a comment. */
export function formatTriageMarkdown(report: TriageReport): string {
  const lines = [
    `# 🚦 PR Triage Report: ${code(report.repo)}`,
    '',
    `> ${markdown(gitName(report.gitVersion))} · merge method: ${report.mergeMethod} · ${report.executionTimeMs} ms · ${report.timestamp}`,
    '',
  ];
  const skipped = describeSkipped(report.skippedPRs);
  if (report.partial) lines.push('> ⚠️ **Partial report:** some results are missing.');
  for (const note of [...skipped, ...report.warnings]) lines.push(`> - ${markdown(note)}`);
  if (lines.at(-1) !== '') lines.push('');

  const bases = Object.values(report.reportsByBase);
  if (bases.length === 0) lines.push('No open pull requests to analyze.');

  for (const base of bases) {
    const summary = summarize(base);
    const name = code(base.baseRefName);
    lines.push(
      `## Base Branch: ${name}`,
      '',
      '| Metric | Count |',
      '|---|---|',
      `| PRs Analyzed | **${summary.total}** |`,
      `| ✅ Clean vs Base | **${summary.clean}** |`,
      `| 💥 Base Conflicts | **${summary.conflicts}** |`,
      `| ⚔️ Cross-PR Conflicts | **${summary.crossConflicts.length}** |`,
      `| 💤 No-Op / Empty | **${summary.noOp}** |`,
      ...(summary.failed > 0 ? [`| ⚠️ Not Evaluated | **${summary.failed}** |`] : []),
      `| ⏳ Stale Base | **${summary.stale}** |`,
      `| 🚂 Merge Trains | **${base.mergeTrains.length}** |`,
      ''
    );

    const { crossConflicts, ignoredConflicts, failedPairs } = summary;
    if (crossConflicts.length + ignoredConflicts.length + failedPairs.length > 0) {
      lines.push('### ⚔️ Conflicts Between Open PRs', '');
      if (crossConflicts.length > 0) {
        lines.push(
          `Each of these PRs merges cleanly into ${name}, but once one lands the other one conflicts.`,
          '',
          '| PRs | Category | Conflicting Files |',
          '|---|---|---|'
        );
        for (const { prA, prB, files, categories } of crossConflicts) {
          lines.push(`| #${prA} ⚔️ #${prB} | ${categories.map(code).join(', ')} | ${listFiles(files, code)} |`);
        }
        lines.push('');
      }
      for (const { prA, prB, reason } of failedPairs) {
        lines.push(`- ⚠️ #${prA} and #${prB} could not be compared: ${markdown(reason)}`);
      }
      if (ignoredConflicts.length > 0) {
        const pairs = ignoredConflicts.map(({ prA, prB }) => `#${prA} ⚔️ #${prB}`).join(', ');
        lines.push(`- Only in ignored files: ${pairs}`);
      }
      if (lines.at(-1) !== '') lines.push('');
    }

    if (base.mergeTrains.length > 0) {
      lines.push(
        '### 🚂 Candidate Merge Trains',
        '',
        'The PRs of each train merge one after another, in this order, without conflicts.',
        ''
      );
      for (const [i, train] of base.mergeTrains.entries()) {
        const prs = train.orderedPrNumbers.map((n) => `#${n}`).join(' → ');
        lines.push(`${i + 1}. ${prs} (${plural(train.touchedFilesCount, 'file')})`);
      }
      lines.push('');
    }

    lines.push(
      '### Open PR Diagnostics',
      '',
      '| PR | Title | Author | Base Status | Ahead/Behind | Relationships / Alerts |',
      '|---|---|---|---|---|---|'
    );
    for (const diag of base.diagnostics) {
      const cells = [
        `#${diag.prNumber}`,
        markdown(diag.title),
        markdown(diag.author ?? 'ghost'),
        diag.isNoOp ? '💤 No-op (changes nothing)' : describeStatus(diag.baseEvaluation),
        diag.commitsBehindBase === null ? '?' : `+${diag.commitsAheadOfBase} / -${diag.commitsBehindBase}`,
        describeAlerts(diag).join('<br/>') || '—',
      ];
      lines.push(`| ${cells.join(' | ')} |`);
    }
    lines.push('');
  }
  return lines.join('\n').trimEnd();
}

const VERDICT: Record<QueueVerdict, string> = {
  ready: '✅ Ready to enqueue',
  blocked: '💥 Blocked',
  unknown: '⚠️ Unknown: something could not be evaluated',
};

export function formatMergeQueueMarkdown(report: MergeQueueCheckReport): string {
  const { candidate, queueEntries } = report;
  const lines = [
    `# 🚦 Merge Queue Check: PR #${candidate.number}`,
    '',
    `**${VERDICT[report.verdict]}**`,
    '',
    ...report.reasons.map((reason) => `- ${markdown(reason)}`),
    ...(report.reasons.length > 0 ? [''] : []),
    `> ${code(report.repo)} · ${code(report.branch)} at ${code(report.baseSha.slice(0, 8))} · ` +
      `PR at ${code(candidate.headSha.slice(0, 8))} · merge method: ${report.mergeMethod} · ` +
      `${markdown(gitName(report.gitVersion))} · ${report.executionTimeMs} ms · ${report.timestamp}`,
    '',
  ];
  const notes = describeQueueNotes(report);
  for (const note of notes) lines.push(`- ℹ️ ${markdown(note)}`);
  if (notes.length > 0) lines.push('');

  const alone = describeStatus(report.baseEvaluation);
  lines.push('| Step | Result |', '|---|---|', `| Merge into ${code(report.branch)} | ${alone} |`);
  if (report.queueEvaluation) {
    lines.push(`| Merge after the queue | ${describeStatus(report.queueEvaluation)} |`);
  }
  lines.push('');

  if (queueEntries.length > 0) {
    lines.push(
      '### Queue Ahead of It',
      '',
      `| Position | PR | Title | Merge in the Queue | Conflicts with #${candidate.number} in |`,
      '|---|---|---|---|---|'
    );
    for (const entry of queueEntries) {
      const files = listFiles(entry.conflictsWithCandidate, code) || '—';
      const status = describeStatus(entry.evaluation);
      lines.push(`| ${entry.position} | #${entry.prNumber} | ${markdown(entry.title)} | ${status} | ${files} |`);
    }
  }
  return lines.join('\n').trimEnd();
}

function describeStatus(evaluation: MergeEvaluation): string {
  if (evaluation.status === 'clean') return '✅ Clean';
  if (evaluation.status === 'conflict') return `💥 Conflict: ${listFiles(conflictFiles(evaluation), code)}`;
  return `⚠️ Not evaluated: ${markdown(describeFailure(evaluation)!)}`;
}

function describeAlerts(diag: PRDiagnostics): string[] {
  const refs = (prs: number[]) => prs.map((n) => `#${n}`).join(', ');
  const alerts: string[] = [];
  if (diag.isDraft) alerts.push('📝 Draft');
  if (diag.isStale) alerts.push(`⏳ Stale (${plural(diag.commitsBehindBase!, 'commit')} behind)`);
  if (diag.stackedOnPR) alerts.push(`🥞 Stacked on #${diag.stackedOnPR}`);
  if (diag.identicalTreePRs.length > 0) alerts.push(`👯 Same result as ${refs(diag.identicalTreePRs)}`);
  if (diag.includesCommitsOfPRs.length > 0) alerts.push(`📦 Includes the commits of ${refs(diag.includesCommitsOfPRs)}`);
  if (diag.subsumedByPRs.length > 0) alerts.push(`🔻 Adds nothing after ${refs(diag.subsumedByPRs)}`);
  return alerts;
}
