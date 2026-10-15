import { describe, it, expect } from 'vitest';
import { MarkdownFormatter } from '../src/formatters/markdown.js';
import { ConsoleFormatter } from '../src/formatters/console.js';
import { TriageReport } from '../src/types.js';

describe('Markdown and Console Formatters', () => {
  it('sanitizes dangerous @mentions and pipe characters', () => {
    expect(MarkdownFormatter.sanitize('@octocat/core-team')).toBe('@\u200boctocat/core-team');
    expect(MarkdownFormatter.sanitize('Fix | security vulnerability')).toBe('Fix \\| security vulnerability');
  });

  it('renders a complete triage markdown report with metrics and merge trains', () => {
    const report: TriageReport = {
      repo: 'carlos/pr-triage',
      toolVersion: '0.1.0',
      timestamp: '2026-10-14T23:00:00Z',
      gitVersion: '2.55.0',
      gitExecutionMode: 'native-trees-2.45+',
      effectiveGitConfig: {},
      assumedMergeMethod: 'merge',
      executionTimeMs: 420,
      partial: false,
      skippedPRs: [],
      reportsByBase: {
        main: {
          baseRefName: 'main',
          baseSha: '1111111111111111111111111111111111111111',
          baseTreeOid: '2222222222222222222222222222222222222222',
          diagnostics: [
            {
              prNumber: 10,
              title: 'Clean Feature',
              author: 'alice',
              headRepo: 'carlos/pr-triage',
              headRefName: 'feat-10',
              baseRefName: 'main',
              headSha: '3333333333333333333333333333333333333333',
              baseEvaluation: { status: 'clean', treeOid: '4444444444444444444444444444444444444444' },
              isNoOp: false,
              includesCommitsOfPRs: [],
              subsumedByPRs: [],
              identicalTreePRs: [],
              commitsBehindBase: 2,
              commitsAheadOfBase: 1,
              isStale: false,
            },
            {
              prNumber: 11,
              title: 'Empty PR',
              author: 'bob',
              headRepo: 'carlos/pr-triage',
              headRefName: 'feat-11',
              baseRefName: 'main',
              headSha: '5555555555555555555555555555555555555555',
              baseEvaluation: { status: 'clean', treeOid: '2222222222222222222222222222222222222222' },
              isNoOp: true,
              includesCommitsOfPRs: [],
              subsumedByPRs: [],
              identicalTreePRs: [],
              commitsBehindBase: 0,
              commitsAheadOfBase: 1,
              isStale: false,
            },
          ],
          pairMatrix: [
            {
              prA: 10,
              prB: 12,
              status: {
                state: 'evaluated',
                evaluation: {
                  status: 'conflict',
                  treeOid: '6666666666666666666666666666666666666666',
                  conflicts: [
                    {
                      paths: ['src/core.ts'],
                      rawType: 'CONFLICT (contents)',
                      category: 'content',
                      message: 'Merge conflict in src/core.ts',
                    },
                  ],
                },
              },
            },
          ],
          mergeTrains: [
            {
              groupId: 'train-a1b2c3d4',
              baseRefName: 'main',
              orderedPrNumbers: [10],
              combinedTreeOid: '4444444444444444444444444444444444444444',
              verifiedByRealCommitChain: true,
              touchedFilesCount: 2,
            },
          ],
        },
      },
    };

    const md = MarkdownFormatter.formatReport(report);
    expect(md).toContain('# 🚦 PR Triage Report');
    expect(md).toContain('PRs Analizados | **2**');
    expect(md).toContain('💤 **No-Op**');
    expect(md).toContain('💥 Conflictos Cruzados entre PRs Abiertos');
    expect(md).toContain('#10 ⚔️ #12');
    expect(md).toContain('Lote 1 (train-a1b2c3d4)');

    const consoleOut = ConsoleFormatter.format(report);
    expect(consoleOut).toContain('PR TRIAGE: carlos/pr-triage');
    expect(consoleOut).toContain('[CLEAN]    #10');
    expect(consoleOut).toContain('[NO-OP]    #11');
  });
});
