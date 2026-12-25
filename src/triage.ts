import { TriageAnalyzer, type AnalyzerOptions } from './core/analyzer.js';
import { Budget } from './core/budget.js';
import { REBASE_WARNING } from './core/landing.js';
import type { GitHubClient } from './github/api.js';
import { fetchOpenPullRequests } from './github/pull-requests.js';
import { withTriageSession, type SessionOptions } from './session.js';
import type { BaseBranchReport, PullRequestRef, SkippedPr, TriageReport } from './types.js';
import { readToolVersion } from './version.js';

export const DEFAULT_TIME_BUDGET_MS = 60_000;

export interface RunTriageOptions
  extends SessionOptions,
    GitHubClient,
    Pick<AnalyzerOptions, 'mergeMethod' | 'staleThreshold' | 'maxFilesPerPR' | 'ignoreHotFiles'> {
  /** Base branches to analyse (defaults to every branch with open PRs). */
  baseRefs?: string[];
  /** Time for the analysis, in milliseconds. Downloads are not included. */
  timeBudgetMs?: number;
}

/** Analyses every open PR against its base branch and against the other PRs. */
export async function runTriage(options: RunTriageOptions): Promise<TriageReport> {
  const startTime = Date.now();
  const { mergeMethod = 'merge' } = options;

  return withTriageSession(options, async ({ runner, sandbox, gitVersion, load }) => {
    const warnings = mergeMethod === 'rebase' ? [REBASE_WARNING] : [];
    const found = await fetchOpenPullRequests(options, options.baseRefs);
    for (const branch of options.baseRefs ?? []) {
      if (!found.some((pr) => pr.baseRefName === branch)) warnings.push(`No open pull requests target "${branch}".`);
    }

    const { prs, bases } = await load(found, [...new Set(found.map((pr) => pr.baseRefName))]);
    const budget = new Budget(options.timeBudgetMs ?? DEFAULT_TIME_BUDGET_MS);
    const analyzer = new TriageAnalyzer(runner, sandbox, {
      ...options,
      mergeMethod,
      upstreamRepo: `${options.owner}/${options.repo}`,
    });

    // The branch with most PRs first, so that a side branch cannot use up its time
    const reportsByBase: Record<string, BaseBranchReport> = {};
    const skippedPRs: SkippedPr[] = [];
    for (const [refName, basePrs] of groupByBase(prs)) {
      const base = bases.get(refName);
      if (!base) {
        warnings.push(`Branch "${refName}" does not exist on the remote: its pull requests were not analysed.`);
        skippedPRs.push(...basePrs.map((pr) => ({ prNumber: pr.number, reason: 'base_not_found' as const })));
        continue;
      }
      reportsByBase[refName] = await analyzer.analyzeBase(base, basePrs, prs, budget);
      skippedPRs.push(...reportsByBase[refName].skippedPRs);
    }

    return {
      repo: `${options.owner}/${options.repo}`,
      toolVersion: readToolVersion(),
      timestamp: new Date().toISOString(),
      gitVersion,
      effectiveGitConfig: { ...sandbox.config },
      mergeMethod,
      executionTimeMs: Date.now() - startTime,
      partial:
        Object.values(reportsByBase).some((report) => report.partial) ||
        skippedPRs.some((skipped) => skipped.reason === 'base_not_found'),
      skippedPRs,
      warnings,
      reportsByBase,
    };
  });
}

function groupByBase(prs: PullRequestRef[]): Array<[string, PullRequestRef[]]> {
  const groups = new Map<string, PullRequestRef[]>();
  for (const pr of prs) groups.set(pr.baseRefName, [...(groups.get(pr.baseRefName) ?? []), pr]);
  return [...groups].sort(([nameA, a], [nameB, b]) => b.length - a.length || nameA.localeCompare(nameB));
}
