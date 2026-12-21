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
    const gitVersion = MarkdownFormatter.sanitize(report.gitVersion).replace(/^git\s+version\s+/i, '');
    lines.push(
      `> Generated in **${report.executionTimeMs} ms** with **Git ${gitVersion}** (\`${MarkdownFormatter.sanitizeCode(report.gitExecutionMode)}\`) on ${MarkdownFormatter.sanitize(report.timestamp)}.`
    );
    lines.push('');

    if (report.partial || report.skippedPRs.length > 0) {
      const skippedList =
        report.skippedPRs.length > 0
          ? ` Skipped: ${report.skippedPRs
              .map((s) => `#${s.prNumber} (${MarkdownFormatter.sanitize(s.reason)})`)
              .join(', ')}.`
          : '';
      lines.push(
        `> ⚠️ **Partial report**${report.partial ? ' (time budget reached)' : ''}.${skippedList}`
      );
      lines.push('');
    }

    for (const [baseRef, baseReport] of Object.entries(report.reportsByBase)) {
      const safeBaseRef = MarkdownFormatter.sanitizeCode(baseRef);
      lines.push(`## Base Branch: \`${safeBaseRef}\``);
      lines.push('');

      // Summary badges / metrics
      const total = baseReport.diagnostics.length;
      const clean = baseReport.diagnostics.filter((d) => d.baseEvaluation.status === 'clean' && !d.isNoOp).length;
      const conflicts = baseReport.diagnostics.filter((d) => d.baseEvaluation.status === 'conflict').length;
      const noOp = baseReport.diagnostics.filter((d) => d.isNoOp).length;
      const stale = baseReport.diagnostics.filter((d) => d.isStale).length;

      lines.push(`| Metric | Count |`);
      lines.push(`|---|---|`);
      lines.push(`| PRs Analyzed | **${total}** |`);
      lines.push(`| ✅ Clean vs Base | **${clean}** |`);
      lines.push(`| 💥 Base Conflicts | **${conflicts}** |`);
      lines.push(`| 💤 No-Op / Empty | **${noOp}** |`);
      lines.push(`| ⏳ Stale Base | **${stale}** |`);
      lines.push(`| 🚂 Merge Train Batches | **${baseReport.mergeTrains.length}** |`);
      lines.push('');

      // Diagnostics Table
      lines.push('### Open PR Diagnostics');
      lines.push('');
      lines.push('| PR | Title | Author | Base Status | Ahead/Behind | Relationships / Alerts |');
      lines.push('|---|---|---|---|---|---|');

      for (const diag of baseReport.diagnostics) {
        const prLink = `#${diag.prNumber}`;
        const title = MarkdownFormatter.sanitize(diag.title);
        const author = MarkdownFormatter.sanitize(diag.author ?? 'ghost');

        let statusBadge = '❓ Unknown';
        if (diag.isNoOp) {
          statusBadge = '💤 **No-Op** (0 net changes)';
        } else if (diag.baseEvaluation.status === 'clean') {
          statusBadge = '✅ Clean';
        } else if (diag.baseEvaluation.status === 'conflict') {
          const fileCount = diag.baseEvaluation.conflicts.length;
          statusBadge = `💥 **Conflict** (${fileCount} ${fileCount === 1 ? 'file' : 'files'})`;
        } else if (diag.baseEvaluation.status === 'timeout') {
          statusBadge = `⏱️ **Timeout** (${diag.baseEvaluation.timeoutMs} ms)`;
        } else if (diag.baseEvaluation.status === 'error') {
          statusBadge = `⚠️ Error: ${MarkdownFormatter.sanitize(diag.baseEvaluation.reason)}`;
        }

        const commitsInfo = `+${diag.commitsAheadOfBase} / -${diag.commitsBehindBase}`;

        const alerts: string[] = [];
        if (diag.isStale) {
          const behind = diag.commitsBehindBase;
          alerts.push(`⏳ *Stale (${behind} ${behind === 1 ? 'commit' : 'commits'} behind)*`);
        }
        if (diag.stackedOnPR) {
          alerts.push(`🥞 Stacked on #${diag.stackedOnPR}`);
        }
        if (diag.identicalTreePRs.length > 0) {
          alerts.push(`👯 Identical duplicate of #${diag.identicalTreePRs.join(', #')}`);
        }
        if (diag.includesCommitsOfPRs.length > 0) {
          alerts.push(`📦 Includes commits from #${diag.includesCommitsOfPRs.join(', #')}`);
        }
        if (diag.subsumedByPRs.length > 0) {
          alerts.push(`🔻 Subsumed by #${diag.subsumedByPRs.join(', #')}`);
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
        lines.push('### 💥 Cross-Conflicts Between Open PRs');
        lines.push(`> These PRs are individually compatible with \`${safeBaseRef}\`, but merging one will cause the other to conflict.`);
        lines.push('');
        lines.push('| PR Pair | Category | Conflicting Files | Detail |');
        lines.push('|---|---|---|---|');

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
        lines.push('### 🚂 Candidate Merge Trains / Unified CI');
        lines.push('> Independent groups verified sequentially in memory without interference.');
        lines.push('');

        for (let i = 0; i < baseReport.mergeTrains.length; i++) {
          const train = baseReport.mergeTrains[i];
          const prCount = train.orderedPrNumbers.length;
          const prLabel = prCount === 1 ? 'PR' : 'PRs';
          const prListHtml = train.orderedPrNumbers.map((n) => `<b>#${n}</b>`).join(' → ');
          const prListMd = train.orderedPrNumbers.map((n) => `**#${n}**`).join(' → ');
          lines.push(`<details>`);
          lines.push(`<summary><b>Batch ${i + 1} (${MarkdownFormatter.sanitize(train.groupId)})</b>: ${prCount} ${prLabel} (${prListHtml})</summary>`);
          lines.push('');
          lines.push(`- **Merge Order:** ${prListMd}`);
          lines.push(`- **Resulting Tree OID:** \`${MarkdownFormatter.sanitizeCode(train.combinedTreeOid)}\``);
          lines.push(`- **Modified Files:** ${train.touchedFilesCount}`);
          lines.push(`- **Verified by Real Commit Chain:** ${train.verifiedByRealCommitChain ? 'Yes ✅' : 'No ❌'}`);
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
