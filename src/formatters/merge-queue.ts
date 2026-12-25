import type { MergeQueueCheckReport } from '../merge-queue.js';
import { MarkdownFormatter } from './markdown.js';

export function formatMergeQueueConsole(report: MergeQueueCheckReport): string {
  const lines: string[] = [];
  const gitVer = report.gitVersion.replace(/^git\s+version\s+/i, '');
  const verdict = report.canEnqueue ? 'READY TO ENQUEUE' : 'BLOCKED';

  lines.push('=================================================================');
  lines.push(`🚦 PR TRIAGE MERGE QUEUE CHECK: ${report.repo} (${report.branch})`);
  lines.push(`   Candidate: #${report.candidate.number} "${report.candidate.title}"`);
  lines.push(`   Verdict:   ${verdict} | Queue PRs: ${report.queueEntries.length} | Time: ${report.executionTimeMs}ms`);
  lines.push(`   Git:       ${gitVer} (${report.gitExecutionMode})`);
  lines.push('=================================================================');
  lines.push('');

  if (!report.queueEnabled) {
    lines.push(`  [INFO] Merge Queue is not enabled on branch "${report.branch}". Checked against base only.`);
  }
  if (report.alreadyInQueue) {
    lines.push(`  [INFO] PR #${report.candidate.number} is already present in the Merge Queue.`);
  }
  if (report.candidateIsNoOp) {
    lines.push(`  [NO-OP] PR #${report.candidate.number} produces zero net changes against ${report.branch}.`);
  }

  lines.push(`  Base (${report.branch} @ ${report.baseSha.slice(0, 8)}): ${report.candidateBaseEvaluation.status.toUpperCase()}`);

  if (report.pairwiseChecks.length > 0) {
    lines.push('');
    lines.push('  Pairwise Checks vs Queued PRs:');
    for (const check of report.pairwiseChecks) {
      const tag = check.evaluation.status === 'clean' ? '[CLEAN]   ' : `[${check.evaluation.status.toUpperCase()}]`;
      const detail =
        check.evaluation.status === 'conflict'
          ? ` -> ${Array.from(new Set(check.evaluation.conflicts.flatMap((c) => c.paths))).join(', ')}`
          : '';
      lines.push(`    pos ${check.position} | #${check.queuePrNumber} ${tag}${detail}`);
    }
  }

  if (report.cumulativeQueueEvaluation) {
    lines.push('');
    lines.push(`  Cumulative Queue Tail Check: ${report.cumulativeQueueEvaluation.status.toUpperCase()}`);
  }

  if (report.blockingReasons.length > 0) {
    lines.push('');
    lines.push('  Blocking Reasons:');
    for (const reason of report.blockingReasons) {
      lines.push(`    - ${reason}`);
    }
  }

  return lines.join('\n');
}

export function formatMergeQueueMarkdown(report: MergeQueueCheckReport): string {
  const lines: string[] = [];
  const gitVer = MarkdownFormatter.sanitize(report.gitVersion).replace(/^git\s+version\s+/i, '');
  const verdict = report.canEnqueue ? '✅ Ready to enqueue' : '💥 Blocked';

  lines.push(`# 🚦 Merge Queue Pre-Check: PR #${report.candidate.number}`);
  lines.push('');
  lines.push(
    `> **Verdict:** ${verdict} | **Repo:** \`${MarkdownFormatter.sanitizeCode(report.repo)}\` | **Branch:** \`${MarkdownFormatter.sanitizeCode(report.branch)}\` | **Git ${gitVer}** | **${report.executionTimeMs} ms**`
  );
  lines.push('');

  if (!report.queueEnabled) {
    lines.push(
      `> ℹ️ Merge Queue is not enabled on \`${MarkdownFormatter.sanitizeCode(report.branch)}\`. Candidate was checked against the base branch only.`
    );
    lines.push('');
  }

  if (report.blockingReasons.length > 0) {
    lines.push('### Blocking Reasons');
    lines.push('');
    for (const reason of report.blockingReasons) {
      lines.push(`- ${MarkdownFormatter.sanitize(reason)}`);
    }
    lines.push('');
  }

  if (report.pairwiseChecks.length > 0) {
    lines.push('### Active Merge Queue Pairwise Checks');
    lines.push('');
    lines.push('| Position | Queued PR | Status | Conflicting Files |');
    lines.push('|---|---|---|---|');
    for (const check of report.pairwiseChecks) {
      const status =
        check.evaluation.status === 'clean'
          ? '✅ Clean'
          : check.evaluation.status === 'conflict'
            ? '💥 Conflict'
            : `⚠️ ${check.evaluation.status}`;
      const files =
        check.evaluation.status === 'conflict'
          ? Array.from(new Set(check.evaluation.conflicts.flatMap((c) => c.paths)))
              .map((f) => `\`${MarkdownFormatter.sanitizeCode(f)}\``)
              .join(', ')
          : '—';
      lines.push(`| ${check.position} | #${check.queuePrNumber} | ${status} | ${files} |`);
    }
    lines.push('');
  }

  if (report.cumulativeQueueEvaluation) {
    const cumStatus =
      report.cumulativeQueueEvaluation.status === 'clean'
        ? '✅ Clean'
        : report.cumulativeQueueEvaluation.status === 'conflict'
          ? '💥 Conflict (cooperative non-transitive)'
          : `⚠️ ${report.cumulativeQueueEvaluation.status}`;
    lines.push(`**Cumulative Queue Tail Check:** ${cumStatus}`);
  }

  return lines.join('\n');
}
