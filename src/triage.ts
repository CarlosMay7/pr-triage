import * as fs from 'node:fs';
import { TriageAnalyzer } from './core/analyzer.js';
import type { GitRunner } from './core/git-runner.js';
import { PathPruner } from './core/pruner.js';
import { fetchOpenPullRequests } from './github/index.js';
import { withTriageSession, type SessionOptions } from './session.js';
import type { BaseBranchReport, PullRequestRef, TriageReport } from './types.js';

export interface RunTriageOptions extends SessionOptions {
  owner: string;
  repo: string;
  token: string;
  /** Optional list of base branch names to analyze. */
  baseRefs?: string[];
  /** Number of commits behind base/CI base before a PR is marked stale. */
  staleThreshold?: number;
  /** Maximum changed files per PR before skipping pairwise evaluation. */
  maxFilesPerPR?: number;
  /** Glob patterns for hot files to ignore during pruning. */
  ignoreHotFiles?: string[];
  /** Overall time budget in milliseconds across analysis. */
  timeBudgetMs?: number;
  /** Assumed merge strategy metadata included in the report. */
  assumedMergeMethod?: 'merge' | 'squash' | 'rebase';
  /** Verify candidate merge trains using real sequential commit chains. */
  verifyWithRealCommitChain?: boolean;
  /** Injectable fetch implementation for testing without network access. */
  fetch?: typeof globalThis.fetch;
  /** Optional GraphQL endpoint override. */
  graphqlEndpoint?: string;
}

function readToolVersion(): string {
  try {
    const pkgUrl = new URL('../package.json', import.meta.url);
    const pkg = JSON.parse(fs.readFileSync(pkgUrl, 'utf8')) as { version?: unknown };
    return typeof pkg.version === 'string' && pkg.version.length > 0 ? pkg.version : '0.0.0';
  } catch {
    return '0.0.0';
  }
}

function parseEffectiveGitConfig(defaultArgs: string[]): Record<string, string> {
  const config: Record<string, string> = {};
  for (let i = 0; i < defaultArgs.length - 1; i++) {
    if (defaultArgs[i] === '-c') {
      const entry = defaultArgs[i + 1];
      const eqIdx = entry.indexOf('=');
      if (eqIdx > 0) {
        config[entry.slice(0, eqIdx)] = entry.slice(eqIdx + 1);
      }
      i++;
    }
  }
  return config;
}

function groupByBaseRef(prs: ReadonlyArray<PullRequestRef>): Map<string, PullRequestRef[]> {
  const grouped = new Map<string, PullRequestRef[]>();
  for (const pr of prs) {
    const existing = grouped.get(pr.baseRefName);
    if (existing) {
      existing.push(pr);
    } else {
      grouped.set(pr.baseRefName, [pr]);
    }
  }
  return grouped;
}

async function collectPartialAndSkipped(
  reportsByBase: Record<string, BaseBranchReport>,
  exceededBudget: boolean,
  runner: GitRunner,
  maxFilesPerPR: number,
  ignoreHotFiles?: string[]
): Promise<{ partial: boolean; skippedPRs: Array<{ prNumber: number; reason: string }> }> {
  let partial = exceededBudget;
  const skippedPRs: Array<{ prNumber: number; reason: string }> = [];
  const seen = new Set<string>();

  const addSkipped = (prNumber: number, reason: string): void => {
    const key = `${prNumber}:${reason}`;
    if (seen.has(key)) return;
    seen.add(key);
    skippedPRs.push({ prNumber, reason });
  };

  let pruner: PathPruner | undefined;

  for (const baseReport of Object.values(reportsByBase)) {
    const diagByPr = new Map(baseReport.diagnostics.map((d) => [d.prNumber, d]));
    const megaCandidates = new Set<number>();

    for (const diag of baseReport.diagnostics) {
      if (diag.baseEvaluation.status === 'timeout') {
        partial = true;
        addSkipped(diag.prNumber, 'timeout');
      }
    }

    for (const pair of baseReport.pairMatrix) {
      if (pair.status.state !== 'skipped') continue;
      if (pair.status.reason === 'time_budget_exceeded') {
        partial = true;
        addSkipped(pair.prA, 'time_budget_exceeded');
        addSkipped(pair.prB, 'time_budget_exceeded');
      } else if (pair.status.reason === 'mega_pr') {
        megaCandidates.add(pair.prA);
        megaCandidates.add(pair.prB);
      } else if (pair.status.reason === 'base_conflict') {
        if (diagByPr.get(pair.prA)?.baseEvaluation.status === 'conflict') {
          addSkipped(pair.prA, 'base_conflict');
        }
        if (diagByPr.get(pair.prB)?.baseEvaluation.status === 'conflict') {
          addSkipped(pair.prB, 'base_conflict');
        }
      }
    }

    // Attribute mega_pr strictly to PRs whose filtered modified file count exceeds maxFilesPerPR.
    if (megaCandidates.size > 0) {
      pruner ??= new PathPruner(runner, { maxFilesPerPR, ignoreHotFiles });
      for (const prNumber of Array.from(megaCandidates).sort((a, b) => a - b)) {
        const diag = diagByPr.get(prNumber);
        if (!diag || diag.baseEvaluation.status !== 'clean') continue;
        const profile = await pruner.buildProfile(
          prNumber,
          baseReport.baseTreeOid,
          diag.baseEvaluation.treeOid
        );
        if (profile.modifiedFiles.length > maxFilesPerPR) {
          addSkipped(prNumber, 'mega_pr');
        }
      }
    }
  }

  return { partial, skippedPRs };
}

/**
 * Orchestrates a complete end-to-end PR triage run: fetches open PRs, then runs Phase 1/2/3 per base branch.
 */
export async function runTriage(options: RunTriageOptions): Promise<TriageReport> {
  const startTime = Date.now();
  const timeBudgetMs = options.timeBudgetMs ?? 60_000;
  const maxFilesPerPR = options.maxFilesPerPR ?? 500;
  const upstreamRepo = `${options.owner}/${options.repo}`;

  return withTriageSession(options, async (session) => {
    const { runner, sandbox, git } = session;
    const prs = await session.ingest(
      await fetchOpenPullRequests({
        owner: options.owner,
        repo: options.repo,
        token: options.token,
        baseRefs: options.baseRefs,
        fetch: options.fetch,
        endpoint: options.graphqlEndpoint,
      })
    );

    const grouped = groupByBaseRef(prs);
    const reportsByBase: Record<string, BaseBranchReport> = {};
    for (const baseRef of Array.from(grouped.keys()).sort()) {
      const analyzer = new TriageAnalyzer(runner, sandbox, {
        upstreamRepo,
        staleThreshold: options.staleThreshold,
        maxFilesPerPR,
        ignoreHotFiles: options.ignoreHotFiles,
        timeBudgetMs: Math.max(1, timeBudgetMs - (Date.now() - startTime)),
        executionMode: git.mode,
        verifyWithRealCommitChain: options.verifyWithRealCommitChain,
      });
      const report = await analyzer.analyzeBase(await session.resolveBaseRef(baseRef), grouped.get(baseRef)!);
      reportsByBase[baseRef] = {
        ...report,
        baseRefName: baseRef,
        mergeTrains: report.mergeTrains.map((t) => ({ ...t, baseRefName: baseRef })),
      };
    }

    const executionTimeMs = Date.now() - startTime;
    const { partial, skippedPRs } = await collectPartialAndSkipped(
      reportsByBase,
      executionTimeMs > timeBudgetMs,
      runner,
      maxFilesPerPR,
      options.ignoreHotFiles
    );

    return {
      repo: upstreamRepo,
      toolVersion: readToolVersion(),
      timestamp: new Date().toISOString(),
      gitVersion: git.raw,
      gitExecutionMode: git.mode,
      effectiveGitConfig: parseEffectiveGitConfig(sandbox.getDefaultArgs()),
      assumedMergeMethod: options.assumedMergeMethod ?? 'merge',
      executionTimeMs,
      partial,
      skippedPRs,
      reportsByBase,
    };
  });
}
