import { BaseBranchReport, TriageReport } from '../types.js';

export class MarkdownFormatter {
  /**
   * Sanitizes user-generated strings (titles, branch names, authors)
   * to avoid unintended @mentions and Markdown injection.
   */
  public static sanitize(text: string | null | undefined): string {
    if (!text) return '';
    return text
      // Replace @ with zero-width space to prevent accidental mention pings
      .replace(/@/g, '@\u200b')
      // Escape pipe characters to protect markdown tables
      .replace(/\|/g, '\\|')
      // Strip control chars
      .replace(/[\r\n\t]+/g, ' ')
      .trim();
  }

  public static formatReport(report: TriageReport): string {
    const lines: string[] = [];

    lines.push(`# 🚦 PR Triage Report: \`${MarkdownFormatter.sanitize(report.repo)}\``);
    lines.push('');
    lines.push(
      `> Generado en **${report.executionTimeMs} ms** con **Git ${report.gitVersion}** (\`${report.gitExecutionMode}\`) el ${report.timestamp}.`
    );
    lines.push('');

    for (const [baseRef, baseReport] of Object.entries(report.reportsByBase)) {
      lines.push(`## Rama Base: \`${MarkdownFormatter.sanitize(baseRef)}\``);
      lines.push('');

      // Summary badges / metrics
      const total = baseReport.diagnostics.length;
      const clean = baseReport.diagnostics.filter((d) => d.baseEvaluation.status === 'clean' && !d.isNoOp).length;
      const conflicts = baseReport.diagnostics.filter((d) => d.baseEvaluation.status === 'conflict').length;
      const noOp = baseReport.diagnostics.filter((d) => d.isNoOp).length;
      const stale = baseReport.diagnostics.filter((d) => d.isStale).length;

      lines.push(`| Métrica | Total |`);
      lines.push(`|---|---|`);
      lines.push(`| PRs Analizados | **${total}** |`);
      lines.push(`| ✅ Limpios con Base | **${clean}** |`);
      lines.push(`| 💥 Conflicto con Base | **${conflicts}** |`);
      lines.push(`| 💤 No-Op / Vacíos | **${noOp}** |`);
      lines.push(`| ⏳ Base Desactualizada (Stale) | **${stale}** |`);
      lines.push(`| 🚂 Lotes de Merge Trains | **${baseReport.mergeTrains.length}** |`);
      lines.push('');

      // Diagnostics Table
      lines.push('### Diagnóstico de PRs Abiertos');
      lines.push('');
      lines.push('| PR | Título | Autor | Estado Base | Ahead/Behind | Relaciones / Alertas |');
      lines.push('|---|---|---|---|---|---|');

      for (const diag of baseReport.diagnostics) {
        const prLink = `#${diag.prNumber}`;
        const title = MarkdownFormatter.sanitize(diag.title);
        const author = MarkdownFormatter.sanitize(diag.author ?? 'ghost');

        let statusBadge = '❓ Desconocido';
        if (diag.isNoOp) {
          statusBadge = '💤 **No-Op** (0 cambios netos)';
        } else if (diag.baseEvaluation.status === 'clean') {
          statusBadge = '✅ Limpio';
        } else if (diag.baseEvaluation.status === 'conflict') {
          statusBadge = `💥 **Conflicto** (${diag.baseEvaluation.conflicts.length} archivos)`;
        } else if (diag.baseEvaluation.status === 'error') {
          statusBadge = `⚠️ Error: ${diag.baseEvaluation.reason}`;
        }

        const commitsInfo = `+${diag.commitsAheadOfBase} / -${diag.commitsBehindBase}`;

        const alerts: string[] = [];
        if (diag.isStale) {
          alerts.push(`⏳ *Stale (${diag.commitsBehindBase} commits atrás)*`);
        }
        if (diag.stackedOnPR) {
          alerts.push(`🥞 Apilado sobre #${diag.stackedOnPR}`);
        }
        if (diag.identicalTreePRs.length > 0) {
          alerts.push(`👯 Duplicado idéntico de #${diag.identicalTreePRs.join(', #')}`);
        }
        if (diag.includesCommitsOfPRs.length > 0) {
          alerts.push(`📦 Incluye commits de #${diag.includesCommitsOfPRs.join(', #')}`);
        }
        if (diag.subsumedByPRs.length > 0) {
          alerts.push(`🔻 Subsumido por #${diag.subsumedByPRs.join(', #')}`);
        }

        const alertsStr = alerts.length > 0 ? alerts.join('<br/>') : '—';

        lines.push(`| ${prLink} | ${title} | ${author} | ${statusBadge} | ${commitsInfo} | ${alertsStr} |`);
      }
      lines.push('');

      // Cross Conflicts Table
      const crossConflicts = baseReport.pairMatrix.filter(
        (p) => p.status.state === 'evaluated' && p.status.evaluation.status === 'conflict'
      );

      if (crossConflicts.length > 0) {
        lines.push('### 💥 Conflictos Cruzados entre PRs Abiertos');
        lines.push('> Estos PRs son compatibles individualmente con `main`, pero si uno se aprueba, el otro entrará en conflicto.');
        lines.push('');
        lines.push('| Par de PRs | Categoría | Archivos en Conflicto | Detalle |');
        lines.push('|---|---|---|---|');

        for (const pair of crossConflicts) {
          if (pair.status.state !== 'evaluated' || pair.status.evaluation.status !== 'conflict') continue;
          const pairLabel = `#${pair.prA} ⚔️ #${pair.prB}`;
          const conflicts = pair.status.evaluation.conflicts;
          const categories = Array.from(new Set(conflicts.map((c) => c.category))).join(', ');
          const files = Array.from(new Set(conflicts.flatMap((c) => c.paths)))
            .map((f) => `\`${f}\``)
            .join(', ');
          const detail = conflicts.map((c) => c.message).join('; ');

          lines.push(`| ${pairLabel} | \`${categories}\` | ${files} | ${MarkdownFormatter.sanitize(detail)} |`);
        }
        lines.push('');
      }

      // Merge Trains
      if (baseReport.mergeTrains.length > 0) {
        lines.push('### 🚂 Candidatos para Merge Trains / CI Unificado');
        lines.push('> Grupos independientes validados secuencialmente en memoria sin interferencia.');
        lines.push('');

        for (let i = 0; i < baseReport.mergeTrains.length; i++) {
          const train = baseReport.mergeTrains[i];
          const prList = train.orderedPrNumbers.map((n) => `**#${n}**`).join(' → ');
          lines.push(`<details>`);
          lines.push(`<summary><b>Lote ${i + 1} (${train.groupId})</b>: ${train.orderedPrNumbers.length} PRs (${prList})</summary>`);
          lines.push('');
          lines.push(`- **Orden de Fusión:** ${prList}`);
          lines.push(`- **Tree OID Resultante:** \`${train.combinedTreeOid}\``);
          lines.push(`- **Archivos Modificados:** ${train.touchedFilesCount}`);
          lines.push(`- **Verificado por Cadena Real:** ${train.verifiedByRealCommitChain ? 'Sí ✅' : 'No ❌'}`);
          lines.push(`</details>`);
          lines.push('');
        }
      }
    }

    return lines.join('\n');
  }
}
