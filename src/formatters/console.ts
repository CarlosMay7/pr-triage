import { TriageReport } from '../types.js';

export class ConsoleFormatter {
  public static format(report: TriageReport): string {
    const lines: string[] = [];

    lines.push('=================================================================');
    lines.push(`🚦 PR TRIAGE: ${report.repo}`);
    lines.push(`   Git: ${report.gitVersion} (${report.gitExecutionMode}) | Time: ${report.executionTimeMs}ms`);
    lines.push('=================================================================');
    lines.push('');

    for (const [baseRef, baseReport] of Object.entries(report.reportsByBase)) {
      lines.push(`Target Base: ${baseRef} (${baseReport.baseSha.slice(0, 8)})`);
      lines.push('-----------------------------------------------------------------');

      for (const diag of baseReport.diagnostics) {
        let statusTag = '[CLEAN]   ';
        if (diag.isNoOp) {
          statusTag = '[NO-OP]   ';
        } else if (diag.baseEvaluation.status === 'conflict') {
          statusTag = '[CONFLICT]';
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
        lines.push(`  ${statusTag} #${diag.prNumber} "${diag.title}" by @${diag.author ?? 'ghost'}${alertStr}`);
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
            const files = Array.from(new Set(pair.status.evaluation.conflicts.flatMap((c) => c.paths))).join(', ');
            lines.push(`     #${pair.prA} vs #${pair.prB} -> ${files}`);
          }
        }
        lines.push('');
      }

      // Merge trains
      if (baseReport.mergeTrains.length > 0) {
        lines.push('  🚂 Candidate Merge Trains:');
        for (const train of baseReport.mergeTrains) {
          lines.push(`     [${train.groupId}] PRs: ${train.orderedPrNumbers.join(' -> ')} (${train.touchedFilesCount} files)`);
        }
        lines.push('');
      }
    }

    return lines.join('\n');
  }
}
