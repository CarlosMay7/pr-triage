import { TriageReport } from '../types.js';

export class ConsoleFormatter {
  /**
   * Strips ANSI escape sequences and ASCII control characters from untrusted text.
   */
  public static sanitize(text: string | null | undefined): string {
    if (!text) return '';
    return text
      .replace(/\x1b\][^\x07]*(?:\x07|\x1b\\)/g, '')
      .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
      .replace(/[\x00-\x1f\x7f]+/g, ' ')
      .trim();
  }

  public static format(report: TriageReport): string {
    const lines: string[] = [];

    lines.push('=================================================================');
    lines.push(`🚦 PR TRIAGE: ${ConsoleFormatter.sanitize(report.repo)}`);
    const gitVersion = ConsoleFormatter.sanitize(report.gitVersion).replace(/^git\s+version\s+/i, '');
    lines.push(`   Git: ${gitVersion} (${ConsoleFormatter.sanitize(report.gitExecutionMode)}) | Time: ${report.executionTimeMs}ms`);
    lines.push('=================================================================');
    lines.push('');

    if (report.partial || report.skippedPRs.length > 0) {
      const skipped =
        report.skippedPRs.length > 0
          ? ` Skipped: ${report.skippedPRs
              .map((s) => `#${s.prNumber} (${ConsoleFormatter.sanitize(s.reason)})`)
              .join(', ')}`
          : '';
      lines.push(`  [PARTIAL]${report.partial ? ' Time budget reached.' : ''}${skipped}`);
      lines.push('');
    }

    for (const [baseRef, baseReport] of Object.entries(report.reportsByBase)) {
      lines.push(`Target Base: ${ConsoleFormatter.sanitize(baseRef)} (${baseReport.baseSha.slice(0, 8)})`);
      lines.push('-----------------------------------------------------------------');

      for (const diag of baseReport.diagnostics) {
        let statusTag = '[CLEAN]   ';
        if (diag.isNoOp) {
          statusTag = '[NO-OP]   ';
        } else if (diag.baseEvaluation.status === 'conflict') {
          statusTag = '[CONFLICT]';
        } else if (diag.baseEvaluation.status === 'timeout') {
          statusTag = '[TIMEOUT] ';
        } else if (diag.baseEvaluation.status === 'error') {
          statusTag = '[ERROR]   ';
        }

        const alerts: string[] = [];
        if (diag.isStale) alerts.push(`stale(-${diag.commitsBehindBase})`);
        if (diag.stackedOnPR) alerts.push(`stacked(#${diag.stackedOnPR})`);
        if (diag.identicalTreePRs.length > 0) alerts.push(`dup(#${diag.identicalTreePRs.join(',')})`);
        if (diag.includesCommitsOfPRs.length > 0) alerts.push(`includes(#${diag.includesCommitsOfPRs.join(',')})`);
        if (diag.subsumedByPRs.length > 0) alerts.push(`subsumed(#${diag.subsumedByPRs.join(',')})`);

        const alertStr = alerts.length > 0 ? ` [${alerts.join(', ')}]` : '';
        const title = ConsoleFormatter.sanitize(diag.title);
        const author = ConsoleFormatter.sanitize(diag.author ?? 'ghost');
        lines.push(`  ${statusTag} #${diag.prNumber} "${title}" by @${author}${alertStr}`);
      }
      lines.push('');

      // Cross conflicts
      const conflicts = baseReport.pairMatrix.filter(
        (p) => p.status.state === 'evaluated' && p.status.evaluation.status === 'conflict'
      );
      if (conflicts.length > 0) {
        lines.push('  💥 Cross-PR Conflicts:');
        for (const pair of conflicts) {
          if (pair.status.state === 'evaluated' && pair.status.evaluation.status === 'conflict') {
            const files = Array.from(new Set(pair.status.evaluation.conflicts.flatMap((c) => c.paths)))
              .map((f) => ConsoleFormatter.sanitize(f))
              .join(', ');
            lines.push(`     #${pair.prA} vs #${pair.prB} -> ${files}`);
          }
        }
        lines.push('');
      }

      // Merge trains
      if (baseReport.mergeTrains.length > 0) {
        lines.push('  🚂 Candidate Merge Trains:');
        for (const train of baseReport.mergeTrains) {
          const fileLabel = train.touchedFilesCount === 1 ? 'file' : 'files';
          lines.push(`     [${ConsoleFormatter.sanitize(train.groupId)}] PRs: ${train.orderedPrNumbers.join(' -> ')} (${train.touchedFilesCount} ${fileLabel})`);
        }
        lines.push('');
      }
    }

    return lines.join('\n');
  }
}
