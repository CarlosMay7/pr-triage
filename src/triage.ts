import * as fs from 'node:fs';
import { TriageAnalyzer } from './core/analyzer.js';
import { assertValidGitRef } from './core/batch-merge.js';
import { GitRunner } from './core/git-runner.js';
import { GitSandbox } from './core/git-sandbox.js';
import { PathPruner } from './core/pruner.js';
import {
  cleanupRefs,
  fetchOpenPullRequests,
  ingestRefs,
  type RefMismatch,
} from './github/index.js';
import type { BaseBranchReport, PullRequestRef, TriageReport } from './types.js';

export interface RunTriageOptions {
  owner: string;
  repo: string;
  token: string;
  /** Local repository directory (defaults to process.cwd()). */
  repoDir?: string;
  /** Git remote name to fetch PR refs from (defaults to 'origin'). */
  remote?: string;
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
  /** Enable CI mode (unshallows shallow checkouts with --filter=blob:none). */
  ciMode?: boolean;
  /** Assumed merge strategy metadata included in the report. */
  assumedMergeMethod?: 'merge' | 'squash' | 'rebase';
  /** Verify candidate merge trains using real sequential commit chains. */
  verifyWithRealCommitChain?: boolean;
  /** Injectable fetch implementation for testing without network access. */
  fetch?: typeof globalThis.fetch;
  /** Optional GraphQL endpoint override. */
  graphqlEndpoint?: string;
  /** Optional callback notified when a force-push mismatch is detected during ref ingestion. */
  onRefMismatches?: (mismatches: RefMismatch[]) => void;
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

async function resolveBaseRefForGit(
  runner: GitRunner,
  baseRefName: string,
  remote: string
): Promise<string> {
  assertValidGitRef(baseRefName, 'baseRefName');
  assertValidGitRef(remote, 'remote');

  const localCheck = await runner.exec(['rev-parse', '--verify', `${baseRefName}^{commit}`]);
  if (localCheck.exitCode === 0 && localCheck.stdout.trim()) {
    return baseRefName;
  }

  const remoteRef = `refs/remotes/${remote}/${baseRefName}`;
  assertValidGitRef(remoteRef, 'remoteRef');
  const remoteCheck = await runner.exec(['rev-parse', '--verify', `${remoteRef}^{commit}`]);
  if (remoteCheck.exitCode === 0 && remoteCheck.stdout.trim()) {
    return remoteRef;
  }

  return baseRefName;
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
 * Orchestrates a complete end-to-end PR triage run:
 *   1. Creates an isolated GitSandbox and validates Git >= 2.40.
 *   2. Fetches open PR metadata from GitHub GraphQL.
 *   3. Ingests explicit per-PR refs into `refs/triage/pr/<n>` (updating SHAs on force-push).
 *   4. Runs Phase 1/2/3 analysis per base branch via `TriageAnalyzer`.
 *   5. Always removes `refs/triage/*` and disposes the temporary object store in `finally`.
 */
export async function runTriage(options: RunTriageOptions): Promise<TriageReport> {
  const startTime = Date.now();
  const repoDir = options.repoDir ?? process.cwd();
  const remote = options.remote ?? 'origin';
  const timeBudgetMs = options.timeBudgetMs ?? 60_000;
  const upstreamRepo = `${options.owner}/${options.repo}`;

  const sandbox = new GitSandbox({ repoDir });
  const runner = new GitRunner(repoDir, sandbox);
  let primaryError: unknown;

  try {
    const gitVersionInfo = await runner.getVersion();

    const fetchedPrs = await fetchOpenPullRequests({
      owner: options.owner,
      repo: options.repo,
      token: options.token,
      baseRefs: options.baseRefs,
      fetch: options.fetch,
      endpoint: options.graphqlEndpoint,
    });

    const ingestResult = await ingestRefs(runner, fetchedPrs, {
      remote,
      ciMode: options.ciMode ?? false,
    });

    // Update headSha on any PR that was force-pushed between GraphQL fetch and git fetch
    let activePrs: PullRequestRef[] = fetchedPrs;
    if (ingestResult.mismatches.length > 0) {
      const actualByPr = new Map<number, string>();
      for (const mismatch of ingestResult.mismatches) {
        actualByPr.set(mismatch.prNumber, mismatch.actualSha);
      }
      activePrs = fetchedPrs.map((pr) => {
        const actualSha = actualByPr.get(pr.number);
        return actualSha ? { ...pr, headSha: actualSha } : pr;
      });
      options.onRefMismatches?.(ingestResult.mismatches);
    }

    const maxFilesPerPR = options.maxFilesPerPR ?? 500;
    const grouped = groupByBaseRef(activePrs);
    const sortedBaseRefs = Array.from(grouped.keys()).sort();
    const reportsByBase: Record<string, BaseBranchReport> = {};

    for (const baseRef of sortedBaseRefs) {
      const basePrs = grouped.get(baseRef)!;
      const remainingBudgetMs = Math.max(1, timeBudgetMs - (Date.now() - startTime));
      const analyzer = new TriageAnalyzer(runner, sandbox, {
        upstreamRepo,
        staleThreshold: options.staleThreshold,
        maxFilesPerPR,
        ignoreHotFiles: options.ignoreHotFiles,
        timeBudgetMs: remainingBudgetMs,
        executionMode: gitVersionInfo.mode,
        verifyWithRealCommitChain: options.verifyWithRealCommitChain,
      });
      const resolvedRef = await resolveBaseRefForGit(runner, baseRef, remote);
      const report = await analyzer.analyzeBase(resolvedRef, basePrs);
      reportsByBase[baseRef] =
        resolvedRef === baseRef
          ? report
          : {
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
      gitVersion: gitVersionInfo.raw,
      gitExecutionMode: gitVersionInfo.mode,
      effectiveGitConfig: parseEffectiveGitConfig(sandbox.getDefaultArgs()),
      assumedMergeMethod: options.assumedMergeMethod ?? 'merge',
      executionTimeMs,
      partial,
      skippedPRs,
      reportsByBase,
    };
  } catch (err) {
    primaryError = err;
    throw err;
  } finally {
    try {
      await cleanupRefs(runner);
    } catch (cleanupErr) {
      if (primaryError === undefined) {
        throw cleanupErr;
      }
    } finally {
      sandbox.dispose();
    }
  }
}
