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
    expect(md).toContain('**Git 2.55.0**');
    expect(md).toContain('## Base Branch: `main`');
    expect(md).toContain('PRs Analyzed | **2**');
    expect(md).toContain('### Open PR Diagnostics');
    expect(md).toContain('💤 **No-Op**');
    expect(md).toContain('💥 Cross-Conflicts Between Open PRs');
    expect(md).toContain('| PR Pair | Category | Conflicting Files | Detail |');
    expect(md).toContain('|---|---|---|---|');
    expect(md).toContain('#10 ⚔️ #12');
    expect(md).toContain('Batch 1 (train-a1b2c3d4)</b>: 1 PR ');
    expect(md).toContain('**Verified by Real Commit Chain:** Yes ✅');

    const consoleOut = ConsoleFormatter.format(report);
    expect(consoleOut).toContain('PR TRIAGE: carlos/pr-triage');
    expect(consoleOut).toContain('Git: 2.55.0 (native-trees-2.45+)');
    expect(consoleOut).toContain('[CLEAN]    #10');
    expect(consoleOut).toContain('[NO-OP]    #11');
    expect(consoleOut).toContain('(2 files)');
  });

  it('blocks HTML tags, Markdown links/images, backtick breakouts, trailing backslashes, and malicious paths', () => {
    const sanitized = MarkdownFormatter.sanitize(
      '<img src="x"> </details> ![evil](https://evil) `code` foo\\|bar @org/team\nline2'
    );
    expect(sanitized).not.toContain('<img');
    expect(sanitized).not.toContain('</details>');
    expect(sanitized).toContain('&lt;img');
    expect(sanitized).toContain('&lt;/details&gt;');
    expect(sanitized).toContain('\\!\\[evil\\]'.replace('\\!', '!'));
    expect(sanitized).toContain('\\`code\\`');
    expect(sanitized).toContain('foo\\\\\\|bar');
    expect(sanitized).toContain('@\u200borg/team');
    expect(sanitized).not.toContain('\n');

    const report: TriageReport = {
      repo: 'owner/repo`</details>',
      toolVersion: '0.1.0',
      timestamp: '2026-10-14T23:00:00Z',
      gitVersion: '2.55.0',
      gitExecutionMode: 'native-trees-2.45+',
      effectiveGitConfig: {},
      assumedMergeMethod: 'merge',
      executionTimeMs: 10,
      partial: true,
      skippedPRs: [{ prNumber: 99, reason: 'mega_pr' }],
      reportsByBase: {
        develop: {
          baseRefName: 'develop',
          baseSha: '1111111111111111111111111111111111111111',
          baseTreeOid: '2222222222222222222222222222222222222222',
          diagnostics: [
            {
              prNumber: 20,
              title: 'Title \x1b[31mred\x1b[0m\r\nspoof',
              author: 'alice',
              headRepo: 'owner/repo',
              headRefName: 'feat-20',
              baseRefName: 'develop',
              headSha: '3333333333333333333333333333333333333333',
              baseEvaluation: { status: 'timeout', timeoutMs: 5000 },
              isNoOp: false,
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
              prA: 20,
              prB: 21,
              status: {
                state: 'evaluated',
                evaluation: {
                  status: 'conflict',
                  treeOid: '6666666666666666666666666666666666666666',
                  conflicts: [
                    {
                      paths: ['a`|<script>@org/team\nb'],
                      rawType: 'CONFLICT (contents)',
                      category: 'content',
                      message: 'Conflict in <img src=x>',
                    },
                  ],
                },
              },
            },
          ],
          mergeTrains: [],
        },
      },
    };

    const md = MarkdownFormatter.formatReport(report);
    expect(md).toContain('Partial report');
    expect(md).toContain('Skipped: #99 (mega\\_pr)');
    expect(md).toContain('`develop`');
    expect(md).not.toContain('`main`');
    expect(md).toContain('⏱️ **Timeout** (5000 ms)');
    expect(md).not.toContain('<script>');
    expect(md).toContain('&lt;script&gt;');
    expect(md).toContain('@\u200borg/team');
    expect(md).not.toContain('`a`');
    expect(md).not.toContain('<img src=x>');

    const consoleOut = ConsoleFormatter.format(report);
    expect(consoleOut).toContain('[TIMEOUT]  #20');
    expect(consoleOut).toContain('[PARTIAL]');
    expect(consoleOut).not.toContain('\x1b[');
    expect(consoleOut).not.toContain('\r\nspoof');
  });

  it('truncates oversized Markdown reports safely within maxLength and closes <details> tags', () => {
    const trains = Array.from({ length: 20 }, (_, i) => ({
      groupId: `train-${i.toString().padStart(8, '0')}`,
      baseRefName: 'main',
      orderedPrNumbers: [i + 1],
      combinedTreeOid: '4'.repeat(40),
      verifiedByRealCommitChain: false,
      touchedFilesCount: 1,
    }));

    const report: TriageReport = {
      repo: 'owner/repo',
      toolVersion: '0.1.0',
      timestamp: '2026-10-14T23:00:00Z',
      gitVersion: '2.55.0',
      gitExecutionMode: 'native-trees-2.45+',
      effectiveGitConfig: {},
      assumedMergeMethod: 'merge',
      executionTimeMs: 42,
      partial: false,
      skippedPRs: [],
      reportsByBase: {
        main: {
          baseRefName: 'main',
          baseSha: '1'.repeat(40),
          baseTreeOid: '2'.repeat(40),
          diagnostics: [],
          pairMatrix: [],
          mergeTrains: trains,
        },
      },
    };

    const md = MarkdownFormatter.formatReport(report, { maxLength: 1000 });
    expect(md.length).toBeLessThanOrEqual(1000);
    expect(md).toContain('Output truncated');
    const opens = (md.match(/<details>/g) ?? []).length;
    const closes = (md.match(/<\/details>/g) ?? []).length;
    expect(closes).toBe(opens);
  });

  it('normalizes duplicated git version prefixes and handles singular/plural English labels', () => {
    const report: TriageReport = {
      repo: 'owner/repo',
      toolVersion: '0.1.0',
      timestamp: '2026-12-21T00:00:00Z',
      gitVersion: 'git version 2.55.0.windows.2',
      gitExecutionMode: 'native-trees-2.45+',
      effectiveGitConfig: {},
      assumedMergeMethod: 'merge',
      executionTimeMs: 50,
      partial: false,
      skippedPRs: [],
      reportsByBase: {
        main: {
          baseRefName: 'main',
          baseSha: '1'.repeat(40),
          baseTreeOid: '2'.repeat(40),
          partial: false,
          diagnostics: [
            {
              prNumber: 1,
              title: 'Single conflict',
              author: 'alice',
              headRepo: 'owner/repo',
              headRefName: 'pr-1',
              baseRefName: 'main',
              headSha: '3'.repeat(40),
              baseEvaluation: {
                status: 'conflict',
                treeOid: '4'.repeat(40),
                conflicts: [
                  {
                    paths: ['a.ts'],
                    rawType: 'CONFLICT (content)',
                    category: 'content',
                    message: 'Conflict in a.ts',
                  },
                ],
              },
              isNoOp: false,
              includesCommitsOfPRs: [],
              subsumedByPRs: [],
              identicalTreePRs: [],
              commitsBehindBase: 1,
              commitsAheadOfBase: 1,
              isStale: true,
            },
            {
              prNumber: 2,
              title: 'Two conflicts',
              author: 'bob',
              headRepo: 'owner/repo',
              headRefName: 'pr-2',
              baseRefName: 'main',
              headSha: '5'.repeat(40),
              baseEvaluation: {
                status: 'conflict',
                treeOid: '6'.repeat(40),
                conflicts: [
                  {
                    paths: ['a.ts'],
                    rawType: 'CONFLICT (content)',
                    category: 'content',
                    message: 'Conflict in a.ts',
                  },
                  {
                    paths: ['b.ts'],
                    rawType: 'CONFLICT (content)',
                    category: 'content',
                    message: 'Conflict in b.ts',
                  },
                ],
              },
              isNoOp: false,
              includesCommitsOfPRs: [],
              subsumedByPRs: [],
              identicalTreePRs: [],
              commitsBehindBase: 3,
              commitsAheadOfBase: 1,
              isStale: true,
            },
          ],
          pairMatrix: [],
          mergeTrains: [
            {
              groupId: 'train-one',
              baseRefName: 'main',
              orderedPrNumbers: [10],
              combinedTreeOid: '7'.repeat(40),
              verifiedByRealCommitChain: false,
              touchedFilesCount: 1,
            },
            {
              groupId: 'train-two',
              baseRefName: 'main',
              orderedPrNumbers: [11, 12],
              combinedTreeOid: '8'.repeat(40),
              verifiedByRealCommitChain: true,
              touchedFilesCount: 3,
            },
          ],
        },
      },
    };

    const md = MarkdownFormatter.formatReport(report);
    expect(md).toContain('**Git 2.55.0.windows.2**');
    expect(md).not.toMatch(/Git\s+git\s+version/i);
    expect(md).toContain('💥 **Conflict** (1 file)');
    expect(md).toContain('💥 **Conflict** (2 files)');
    expect(md).toContain('*Stale (1 commit behind)*');
    expect(md).toContain('*Stale (3 commits behind)*');
    expect(md).toContain('Batch 1 (train-one)</b>: 1 PR ');
    expect(md).toContain('Batch 2 (train-two)</b>: 2 PRs ');

    const consoleOut = ConsoleFormatter.format(report);
    expect(consoleOut).toContain('Git: 2.55.0.windows.2 (native-trees-2.45+)');
    expect(consoleOut).not.toMatch(/Git:\s+git\s+version/i);
    expect(consoleOut).toContain('(1 file)');
    expect(consoleOut).toContain('(3 files)');

    const upperReport: TriageReport = { ...report, gitVersion: '  GIT VERSION 2.45.4' };
    expect(MarkdownFormatter.formatReport(upperReport)).toContain('**Git 2.45.4**');
    expect(ConsoleFormatter.format(upperReport)).toContain('Git: 2.45.4 ');
  });
});
