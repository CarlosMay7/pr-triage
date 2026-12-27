import { analyzeBase, type AnalysisOptions } from './core/analyzer.js';
import { Budget } from './core/budget.js';
import { fetchOpenPullRequests } from './github/pull-requests.js';
import { DEFAULT_TIME_BUDGET_MS, REBASE_WARNING, withTriageSession, type SessionOptions } from './session.js';
import type { BaseBranchReport, PullRequestRef, SkippedPr, TriageReport } from './types.js';
import { readToolVersion } from './version.js';

export interface RunTriageOptions extends SessionOptions, AnalysisOptions {
  /** Base branches to analyse (defaults to every branch with open PRs). */
  baseRefs?: string[];
}

/** Analyses every open PR against its base branch and against the other PRs. */
export async function runTriage(options: RunTriageOptions): Promise<TriageReport> {
  const startTime = Date.now();
  const { mergeMethod = 'merge', baseRefs = [] } = options;

  return withTriageSession(options, async ({ runner, sandbox, gitVersion, repository, load }) => {
    const warnings = mergeMethod === 'rebase' ? [REBASE_WARNING] : [];
    // All of them, because the parent of a stacked PR has another base branch
    const openPrs = await fetchOpenPullRequests({ ...options, ...repository });
    const found = openPrs.filter((pr) => baseRefs.length === 0 || baseRefs.includes(pr.baseRefName));
    for (const branch of baseRefs) {
      if (!found.some((pr) => pr.baseRefName === branch)) warnings.push(`No open pull requests target "${branch}".`);
    }

    const { prs, bases } = await load(found, [...new Set(found.map((pr) => pr.baseRefName))]);
    const budget = new Budget(options.timeBudgetMs ?? DEFAULT_TIME_BUDGET_MS);

    // The branch with most PRs first, so that a side branch cannot use up its time
    const reportsByBase: Record<string, BaseBranchReport> = {};
    const skippedPRs: SkippedPr[] = [];
    for (const [refName, basePrs] of groupByBase(prs)) {
      const base = bases.get(refName);
      if (!base) {
        warnings.push(`Branch "${refName}" does not exist on the remote: its pull requests were not analyzed.`);
        skippedPRs.push(...basePrs.map((pr) => ({ prNumber: pr.prNumber, reason: 'base_not_found' as const })));
        continue;
      }
      const report = await analyzeBase({ runner, sandbox, budget }, base, basePrs, openPrs, options);
      reportsByBase[refName] = report;
      skippedPRs.push(...report.skippedPRs);
    }

    return {
      repo: `${repository.owner}/${repository.repo}`,
      toolVersion: readToolVersion(),
      timestamp: new Date().toISOString(),
      gitVersion,
      effectiveGitConfig: { ...sandbox.config },
      mergeMethod,
      executionTimeMs: Date.now() - startTime,
      partial: skippedPRs.length > 0,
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
