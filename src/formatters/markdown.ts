import { TriageReport } from '../types.js';

export const GITHUB_COMMENT_MAX_LENGTH = 65_536;
export const GITHUB_STEP_SUMMARY_MAX_BYTES = 1_048_576;

export interface MarkdownFormatOptions {
  maxLength?: number;
}

export class MarkdownFormatter {
  /**
   * Sanitizes user-generated strings (titles, branch names, authors, messages)
   * to avoid unintended @mentions, raw HTML, and Markdown injection.
   */
  public static sanitize(text: string | null | undefined): string {
    if (!text) return '';
    return text
      // Replace ASCII control chars (CR, LF, TAB, etc.) with spaces
      .replace(/[\x00-\x1f\x7f]+/g, ' ')
      // Escape backslashes first to prevent trailing-backslash pipe breakouts
      .replace(/\\/g, '\\\\')
      // Escape HTML angle brackets to block raw HTML / </details> / <img> injection
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      // Escape Markdown metacharacters (links, images, emphasis, code spans, tables)
      .replace(/([`[\]()*_~|])/g, '\\$1')
      // Neutralize @mentions with a zero-width space
      .replace(/@/g, '@\u200b')
      .trim();
  }

  /**
   * Sanitizes text intended to be wrapped inside an inline Markdown code span.
   * Strips backticks and control chars, escapes backslashes/pipes/HTML, and neutralizes @mentions.
   */
  public static sanitizeCode(text: string | null | undefined): string {
    if (!text) return '';
    return text
      .replace(/[\x00-\x1f\x7f]+/g, ' ')
      .replace(/\\/g, '\\\\')
      .replace(/`/g, '')
      .replace(/\|/g, '\\|')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/@/g, '@\u200b')
      .trim();
  }

  public static formatReport(report: TriageReport, options?: MarkdownFormatOptions): string {
    const maxLength = options?.maxLength ?? GITHUB_COMMENT_MAX_LENGTH;
    const lines: string[] = [];

    lines.push(`# 🚦 PR Triage Report: \`${MarkdownFormatter.sanitizeCode(report.repo)}\``);
    lines.push('');
    lines.push(
      `> Generado en **${report.executionTimeMs} ms** con **Git ${MarkdownFormatter.sanitize(report.gitVersion)}** (\`${MarkdownFormatter.sanitizeCode(report.gitExecutionMode)}\`) el ${MarkdownFormatter.sanitize(report.timestamp)}.`
    );
    lines.push('');

    if (report.partial || report.skippedPRs.length > 0) {
      const skippedList =
        report.skippedPRs.length > 0
          ? ` Omitidos: ${report.skippedPRs
              .map((s) => `#${s.prNumber} (${MarkdownFormatter.sanitize(s.reason)})`)
              .join(', ')}.`
          : '';
      lines.push(
        `> ⚠️ **Reporte parcial**${report.partial ? ' (presupuesto de tiempo alcanzado)' : ''}.${skippedList}`
      );
      lines.push('');
    }

    for (const [baseRef, baseReport] of Object.entries(report.reportsByBase)) {
      const safeBaseRef = MarkdownFormatter.sanitizeCode(baseRef);
      lines.push(`## Rama Base: \`${safeBaseRef}\``);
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
        } else if (diag.baseEvaluation.status === 'timeout') {
          statusBadge = `⏱️ **Timeout** (${diag.baseEvaluation.timeoutMs} ms)`;
        } else if (diag.baseEvaluation.status === 'error') {
          statusBadge = `⚠️ Error: ${MarkdownFormatter.sanitize(diag.baseEvaluation.reason)}`;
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
        lines.push(`> Estos PRs son compatibles individualmente con \`${safeBaseRef}\`, pero si uno se aprueba, el otro entrará en conflicto.`);
        lines.push('');
        lines.push('| Par de PRs | Categoría | Archivos en Conflicto | Detalle |');
        lines.push('|---|---|---|');

        for (const pair of crossConflicts) {
          if (pair.status.state !== 'evaluated' || pair.status.evaluation.status !== 'conflict') continue;
          const pairLabel = `#${pair.prA} ⚔️ #${pair.prB}`;
          const conflicts = pair.status.evaluation.conflicts;
          const categories = Array.from(new Set(conflicts.map((c) => MarkdownFormatter.sanitizeCode(c.category)))).join(', ');
          const files = Array.from(new Set(conflicts.flatMap((c) => c.paths)))
            .map((f) => `\`${MarkdownFormatter.sanitizeCode(f)}\``)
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
          const prListHtml = train.orderedPrNumbers.map((n) => `<b>#${n}</b>`).join(' → ');
          const prListMd = train.orderedPrNumbers.map((n) => `**#${n}**`).join(' → ');
          lines.push(`<details>`);
          lines.push(`<summary><b>Lote ${i + 1} (${MarkdownFormatter.sanitize(train.groupId)})</b>: ${train.orderedPrNumbers.length} PRs (${prListHtml})</summary>`);
          lines.push('');
          lines.push(`- **Orden de Fusión:** ${prListMd}`);
          lines.push(`- **Tree OID Resultante:** \`${MarkdownFormatter.sanitizeCode(train.combinedTreeOid)}\``);
          lines.push(`- **Archivos Modificados:** ${train.touchedFilesCount}`);
          lines.push(`- **Verificado por Cadena Real:** ${train.verifiedByRealCommitChain ? 'Sí ✅' : 'No ❌'}`);
          lines.push(`</details>`);
          lines.push('');
        }
      }
    }

    return MarkdownFormatter.truncateSafely(lines.join('\n'), maxLength);
  }

  private static truncateSafely(markdown: string, maxLength: number): string {
    if (markdown.length <= maxLength) return markdown;

    const notice = `\n\n> ⚠️ Output truncated to fit platform size limit (${maxLength} chars).`;
    const budget = Math.max(0, maxLength - notice.length);
    const slice = markdown.slice(0, budget);
    const lastNewline = slice.lastIndexOf('\n');
    let kept = lastNewline > 0 ? slice.slice(0, lastNewline) : slice;

    // Close any unclosed <details> tags introduced before truncation
    const openCount = (kept.match(/<details>/g) ?? []).length;
    const closeCount = (kept.match(/<\/details>/g) ?? []).length;
    const unclosed = Math.max(0, openCount - closeCount);
    const closingTags = unclosed > 0 ? '\n' + '</details>\n'.repeat(unclosed) : '';

    const suffix = closingTags + notice;
    if (kept.length + suffix.length > maxLength) {
      kept = kept.slice(0, Math.max(0, maxLength - suffix.length));
    }

    const result = kept + suffix;
    return result.length <= maxLength ? result : result.slice(0, maxLength);
  }
}
