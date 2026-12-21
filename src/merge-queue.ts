import { assertValidGitRef, BatchMergeCoordinator, type MergeTask } from './core/batch-merge.js';
import { GitRunner, type GitExecutionMode } from './core/git-runner.js';
import { GitSandbox } from './core/git-sandbox.js';
import { MarkdownFormatter } from './formatters/markdown.js';
import {
  cleanupRefs,
  fetchMergeQueueEntries,
  fetchPullRequestByNumber,
  ingestRefs,
  type RefMismatch,
} from './github/index.js';
import type { MergeEvaluation, PullRequestRef } from './types.js';

export interface CheckMergeQueueOptions {
  owner: string;
  repo: string;
  token: string;
  /** Pull Request number to evaluate against the active Merge Queue. */
  prNumber: number;
  /** Override target base branch (defaults to candidate PR's baseRefName). */
  baseRef?: string;
  /** Local repository directory (defaults to process.cwd()). */
  repoDir?: string;
  /** Git remote name to fetch PR refs from (defaults to 'origin'). */
  remote?: string;
  /** Overall time budget in milliseconds (defaults to 60000). */
  timeBudgetMs?: number;
  /** Enable CI mode (unshallows shallow checkouts with --filter=blob:none). */
  ciMode?: boolean;
  /** Optional execution mode override (for testing commit-tree fallback on Git 2.45+). */
  executionMode?: GitExecutionMode;
  /** Injectable fetch implementation for testing without network access. */
  fetch?: typeof globalThis.fetch;
  /** Optional GraphQL endpoint override. */
  graphqlEndpoint?: string;
  /** Optional callback notified when a force-push mismatch is detected during ref ingestion. */
  onRefMismatches?: (mismatches: RefMismatch[]) => void;
}

export interface QueueEntrySummary {
  position: number;
  state: string;
  prNumber: number;
  title: string;
  headSha: string;
  baseEvaluation: MergeEvaluation;
}

export interface QueuePairCheck {
  queuePrNumber: number;
  position: number;
  evaluation: MergeEvaluation;
}

export interface MergeQueueCheckReport {
  repo: string;
  branch: string;
  baseSha: string;
  baseTreeOid: string;
  gitVersion: string;
  gitExecutionMode: GitExecutionMode;
  executionTimeMs: number;
  queueEnabled: boolean;
  candidate: PullRequestRef;
  candidateBaseEvaluation: MergeEvaluation;
  candidateIsNoOp: boolean;
  alreadyInQueue: boolean;
  queueEntries: QueueEntrySummary[];
  pairwiseChecks: QueuePairCheck[];
  /**
   * Evaluation of merging the candidate PR on top of the cumulative combined state
   * of all clean PRs currently in the merge queue (`base + Q_1 + ... + Q_k + candidate`).
   * Null when the queue has no other clean PRs or the candidate already fails against base.
   */
  cumulativeQueueEvaluation: MergeEvaluation | null;
  canEnqueue: boolean;
  blockingReasons: string[];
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

/**
 * Checks whether a candidate PR can cleanly enter the active GitHub Merge Queue
 * without conflicting with the base branch, any individual queued PR, or the
 * cumulative combination of all queued PRs (`base + Q_1 + ... + Q_k + candidate`).
 */
export async function checkAgainstMergeQueue(
  options: CheckMergeQueueOptions
): Promise<MergeQueueCheckReport> {
  const startTime = Date.now();
  const repoDir = options.repoDir ?? process.cwd();
  const remote = options.remote ?? 'origin';
  const timeBudgetMs = options.timeBudgetMs ?? 60_000;
  const deadlineMs = startTime + timeBudgetMs;
  const upstreamRepo = `${options.owner}/${options.repo}`;

  const sandbox = new GitSandbox({ repoDir });
  const runner = new GitRunner(repoDir, sandbox);
  let primaryError: unknown;

  try {
    const gitVersionInfo = await runner.getVersion();
    const executionMode = options.executionMode ?? gitVersionInfo.mode;

    const fetchedCandidate = await fetchPullRequestByNumber({
      owner: options.owner,
      repo: options.repo,
      prNumber: options.prNumber,
      token: options.token,
      fetch: options.fetch,
      endpoint: options.graphqlEndpoint,
    });

    const targetBranch = options.baseRef?.trim() || fetchedCandidate.baseRefName;
    const queueSnapshot = await fetchMergeQueueEntries({
      owner: options.owner,
      repo: options.repo,
      branch: targetBranch,
      token: options.token,
      fetch: options.fetch,
      endpoint: options.graphqlEndpoint,
    });

    const alreadyInQueue = queueSnapshot.entries.some(
      (entry) => entry.pr.number === fetchedCandidate.number
    );
    const otherQueueEntries = queueSnapshot.entries.filter(
      (entry) => entry.pr.number !== fetchedCandidate.number
    );

    // Fetch only the candidate PR and queued PRs
    const allPrsToFetch: PullRequestRef[] = [
      fetchedCandidate,
      ...otherQueueEntries.map((entry) => entry.pr),
    ];

    const ingestResult = await ingestRefs(runner, allPrsToFetch, {
      remote,
      ciMode: options.ciMode ?? false,
    });

    const actualShaByPr = new Map<number, string>();
    if (ingestResult.mismatches.length > 0) {
      for (const mismatch of ingestResult.mismatches) {
        actualShaByPr.set(mismatch.prNumber, mismatch.actualSha);
      }
      options.onRefMismatches?.(ingestResult.mismatches);
    }

    const candidate: PullRequestRef = actualShaByPr.has(fetchedCandidate.number)
      ? { ...fetchedCandidate, headSha: actualShaByPr.get(fetchedCandidate.number)! }
      : fetchedCandidate;

    const resolvedQueueEntries = otherQueueEntries.map((entry) => ({
      ...entry,
      pr: actualShaByPr.has(entry.pr.number)
        ? { ...entry.pr, headSha: actualShaByPr.get(entry.pr.number)! }
        : entry.pr,
    }));

    const resolvedBaseRef = await resolveBaseRefForGit(runner, targetBranch, remote);
    const baseShaRes = await runner.exec(['rev-parse', '--verify', `${resolvedBaseRef}^{commit}`]);
    if (baseShaRes.exitCode !== 0 || !baseShaRes.stdout.trim()) {
      throw new Error(`Failed to resolve base branch "${targetBranch}": ${baseShaRes.stderr.trim()}`);
    }
    const baseSha = baseShaRes.stdout.trim();

    const baseTreeRes = await runner.exec(['rev-parse', '--verify', `${baseSha}^{tree}`]);
    if (baseTreeRes.exitCode !== 0 || !baseTreeRes.stdout.trim()) {
      throw new Error(`Failed to resolve tree for base "${targetBranch}": ${baseTreeRes.stderr.trim()}`);
    }
    const baseTreeOid = baseTreeRes.stdout.trim();

    const oidLabels = new Map<string, string>();
    oidLabels.set(candidate.headSha, `#${candidate.number} (${candidate.headRefName})`);
    for (const entry of resolvedQueueEntries) {
      oidLabels.set(entry.pr.headSha, `#${entry.pr.number} (${entry.pr.headRefName})`);
    }

    const remainingTimeout = () => Math.max(1, deadlineMs - Date.now());

    // Phase 1: Project candidate + all queued PRs onto baseSha (without forced --merge-base)
    const phase1Coordinator = new BatchMergeCoordinator({
      cwd: sandbox.repoDir,
      sandbox,
      oidLabels,
      timeoutMs: remainingTimeout(),
      deadlineMs,
    });

    const phase1Tasks: MergeTask[] = [
      { id: `base-${candidate.number}`, branchA: baseSha, branchB: candidate.headSha },
      ...resolvedQueueEntries.map((entry) => ({
        id: `base-${entry.pr.number}`,
        branchA: baseSha,
        branchB: entry.pr.headSha,
      })),
    ];

    const phase1Results = await phase1Coordinator.evaluateBatch(phase1Tasks);
    const candidateBaseEvaluation: MergeEvaluation = phase1Results.get(`base-${candidate.number}`) ?? {
      status: 'error',
      reason: 'git_fatal',
      stderr: 'No evaluation returned for candidate PR',
    };

    const candidateIsNoOp =
      candidateBaseEvaluation.status === 'clean' &&
      candidateBaseEvaluation.treeOid === baseTreeOid;

    const queueEntrySummaries: QueueEntrySummary[] = resolvedQueueEntries.map((entry) => ({
      position: entry.position,
      state: entry.state,
      prNumber: entry.pr.number,
      title: entry.pr.title,
      headSha: entry.pr.headSha,
      baseEvaluation: phase1Results.get(`base-${entry.pr.number}`) ?? {
        status: 'error',
        reason: 'git_fatal',
        stderr: 'No evaluation returned for queued PR',
      },
    }));

    // Helper: wrap a Tree OID into a synthetic commit when in Git 2.40-2.44 fallback mode
    const syntheticCommitCache = new Map<string, string>();
    const toMergeRef = async (treeOid: string, label: string): Promise<string> => {
      oidLabels.set(treeOid, label);
      if (executionMode === 'native-trees-2.45+') {
        return treeOid;
      }
      const cached = syntheticCommitCache.get(treeOid);
      if (cached) return cached;
      const commitOid = await runner.commitTree(
        treeOid,
        [baseSha],
        'triage-queue-proj',
        remainingTimeout()
      );
      syntheticCommitCache.set(treeOid, commitOid);
      oidLabels.set(commitOid, label);
      return commitOid;
    };

    const baseProjectionRef = executionMode === 'native-trees-2.45+' ? baseTreeOid : baseSha;
    const pairwiseChecks: QueuePairCheck[] = [];
    let cumulativeQueueEvaluation: MergeEvaluation | null = null;
    const blockingReasons: string[] = [];

    if (candidateBaseEvaluation.status !== 'clean') {
      blockingReasons.push(
        candidateBaseEvaluation.status === 'conflict'
          ? `PR #${candidate.number} conflicts with base branch "${targetBranch}"`
          : `PR #${candidate.number} failed base evaluation (${candidateBaseEvaluation.status})`
      );
    } else {
      const candidateRef = await toMergeRef(
        candidateBaseEvaluation.treeOid,
        `#${candidate.number} (${candidate.headRefName})`
      );

      const cleanQueueEntries = queueEntrySummaries.filter(
        (entry) => entry.baseEvaluation.status === 'clean'
      );

      if (cleanQueueEntries.length > 0) {
        const queueRefs = new Map<number, string>();
        for (const entry of cleanQueueEntries) {
          if (entry.baseEvaluation.status === 'clean') {
            queueRefs.set(
              entry.prNumber,
              await toMergeRef(entry.baseEvaluation.treeOid, `#${entry.prNumber} (queue #${entry.position})`)
            );
          }
        }

        // Phase 2: Pairwise checks (candidate vs each clean queued PR)
        const phase2Coordinator = new BatchMergeCoordinator({
          cwd: sandbox.repoDir,
          sandbox,
          oidLabels,
          timeoutMs: remainingTimeout(),
          deadlineMs,
        });

        const pairTasks: MergeTask[] = cleanQueueEntries.map((entry) => ({
          id: `pair-${entry.prNumber}`,
          base: baseProjectionRef,
          branchA: queueRefs.get(entry.prNumber)!,
          branchB: candidateRef,
        }));

        const pairResults = await phase2Coordinator.evaluateBatch(pairTasks);
        for (const entry of cleanQueueEntries) {
          const evaluation = pairResults.get(`pair-${entry.prNumber}`) ?? {
            status: 'error',
            reason: 'git_fatal',
            stderr: 'No evaluation returned',
          };
          pairwiseChecks.push({
            queuePrNumber: entry.prNumber,
            position: entry.position,
            evaluation,
          });
          if (evaluation.status === 'conflict') {
            const files = Array.from(new Set(evaluation.conflicts.flatMap((c) => c.paths)));
            blockingReasons.push(
              `Conflicts with queued PR #${entry.prNumber} (position ${entry.position})` +
                (files.length > 0 ? ` in ${files.join(', ')}` : '')
            );
          } else if (evaluation.status !== 'clean') {
            blockingReasons.push(
              `Pairwise evaluation against queued PR #${entry.prNumber} failed (${evaluation.status})`
            );
          }
        }

        // Phase 3: Cumulative queue evaluation (base + Q_1 + ... + Q_k + candidate)
        // Detects cooperative non-transitive conflicts (e.g. Q_1 + Q_2 empty a dir, candidate adds a file in it).
        const cumulativeCoordinator = new BatchMergeCoordinator({
          cwd: sandbox.repoDir,
          sandbox,
          oidLabels,
          concurrency: 1,
          timeoutMs: remainingTimeout(),
          deadlineMs,
        });

        let accumulatedTreeOid =
          cleanQueueEntries[0].baseEvaluation.status === 'clean'
            ? cleanQueueEntries[0].baseEvaluation.treeOid
            : baseTreeOid;
        let accumulatedRef = queueRefs.get(cleanQueueEntries[0].prNumber)!;
        const accumulatedPrs: number[] = [cleanQueueEntries[0].prNumber];

        for (let i = 1; i < cleanQueueEntries.length; i++) {
          const nextEntry = cleanQueueEntries[i];
          const nextRef = queueRefs.get(nextEntry.prNumber)!;
          const stepId = `acc-${i}`;
          const stepRes = await cumulativeCoordinator.evaluateBatch([
            {
              id: stepId,
              base: baseProjectionRef,
              branchA: accumulatedRef,
              branchB: nextRef,
            },
          ]);
          const stepEval = stepRes.get(stepId);
          if (stepEval && stepEval.status === 'clean') {
            accumulatedTreeOid = stepEval.treeOid;
            accumulatedPrs.push(nextEntry.prNumber);
            accumulatedRef = await toMergeRef(
              accumulatedTreeOid,
              `queue[${accumulatedPrs.map((n) => `#${n}`).join('+')}]`
            );
          }
        }

        const finalStepId = 'cumulative-candidate';
        const finalRes = await cumulativeCoordinator.evaluateBatch([
          {
            id: finalStepId,
            base: baseProjectionRef,
            branchA: accumulatedRef,
            branchB: candidateRef,
          },
        ]);
        cumulativeQueueEvaluation = finalRes.get(finalStepId) ?? {
          status: 'error',
          reason: 'git_fatal',
          stderr: 'No cumulative evaluation returned',
        };

        if (
          cumulativeQueueEvaluation.status === 'conflict' &&
          pairwiseChecks.every((p) => p.evaluation.status === 'clean')
        ) {
          const files = Array.from(
            new Set(cumulativeQueueEvaluation.conflicts.flatMap((c) => c.paths))
          );
          blockingReasons.push(
            `Cooperative conflict against combined queue (${accumulatedPrs.map((n) => `#${n}`).join(' + ')})` +
              (files.length > 0 ? ` in ${files.join(', ')}` : '')
          );
        } else if (
          cumulativeQueueEvaluation.status !== 'clean' &&
          cumulativeQueueEvaluation.status !== 'conflict'
        ) {
          blockingReasons.push(
            `Cumulative queue evaluation failed (${cumulativeQueueEvaluation.status})`
          );
        }
      }
    }

    const canEnqueue =
      candidateBaseEvaluation.status === 'clean' &&
      pairwiseChecks.every((p) => p.evaluation.status === 'clean') &&
      (cumulativeQueueEvaluation === null || cumulativeQueueEvaluation.status === 'clean');

    return {
      repo: upstreamRepo,
      branch: targetBranch,
      baseSha,
      baseTreeOid,
      gitVersion: gitVersionInfo.raw,
      gitExecutionMode: executionMode,
      executionTimeMs: Date.now() - startTime,
      queueEnabled: queueSnapshot.enabled,
      candidate,
      candidateBaseEvaluation,
      candidateIsNoOp,
      alreadyInQueue,
      queueEntries: queueEntrySummaries,
      pairwiseChecks,
      cumulativeQueueEvaluation,
      canEnqueue,
      blockingReasons,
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

export function formatMergeQueueConsole(report: MergeQueueCheckReport): string {
  const lines: string[] = [];
  const gitVer = report.gitVersion.replace(/^git\s+version\s+/i, '');
  const verdict = report.canEnqueue ? 'READY TO ENQUEUE' : 'BLOCKED';

  lines.push('=================================================================');
  lines.push(`🚦 PR TRIAGE MERGE QUEUE CHECK: ${report.repo} (${report.branch})`);
  lines.push(`   Candidate: #${report.candidate.number} "${report.candidate.title}"`);
  lines.push(`   Verdict:   ${verdict} | Queue PRs: ${report.queueEntries.length} | Time: ${report.executionTimeMs}ms`);
  lines.push(`   Git:       ${gitVer} (${report.gitExecutionMode})`);
  lines.push('=================================================================');
  lines.push('');

  if (!report.queueEnabled) {
    lines.push(`  [INFO] Merge Queue is not enabled on branch "${report.branch}". Checked against base only.`);
  }
  if (report.alreadyInQueue) {
    lines.push(`  [INFO] PR #${report.candidate.number} is already present in the Merge Queue.`);
  }
  if (report.candidateIsNoOp) {
    lines.push(`  [NO-OP] PR #${report.candidate.number} produces zero net changes against ${report.branch}.`);
  }

  lines.push(`  Base (${report.branch} @ ${report.baseSha.slice(0, 8)}): ${report.candidateBaseEvaluation.status.toUpperCase()}`);

  if (report.pairwiseChecks.length > 0) {
    lines.push('');
    lines.push('  Pairwise Checks vs Queued PRs:');
    for (const check of report.pairwiseChecks) {
      const tag = check.evaluation.status === 'clean' ? '[CLEAN]   ' : `[${check.evaluation.status.toUpperCase()}]`;
      const detail =
        check.evaluation.status === 'conflict'
          ? ` -> ${Array.from(new Set(check.evaluation.conflicts.flatMap((c) => c.paths))).join(', ')}`
          : '';
      lines.push(`    pos ${check.position} | #${check.queuePrNumber} ${tag}${detail}`);
    }
  }

  if (report.cumulativeQueueEvaluation) {
    lines.push('');
    lines.push(`  Cumulative Queue Tail Check: ${report.cumulativeQueueEvaluation.status.toUpperCase()}`);
  }

  if (report.blockingReasons.length > 0) {
    lines.push('');
    lines.push('  Blocking Reasons:');
    for (const reason of report.blockingReasons) {
      lines.push(`    - ${reason}`);
    }
  }

  return lines.join('\n');
}

export function formatMergeQueueMarkdown(report: MergeQueueCheckReport): string {
  const lines: string[] = [];
  const gitVer = MarkdownFormatter.sanitize(report.gitVersion).replace(/^git\s+version\s+/i, '');
  const verdict = report.canEnqueue ? '✅ Ready to enqueue' : '💥 Blocked';

  lines.push(`# 🚦 Merge Queue Pre-Check: PR #${report.candidate.number}`);
  lines.push('');
  lines.push(
    `> **Verdict:** ${verdict} | **Repo:** \`${MarkdownFormatter.sanitizeCode(report.repo)}\` | **Branch:** \`${MarkdownFormatter.sanitizeCode(report.branch)}\` | **Git ${gitVer}** | **${report.executionTimeMs} ms**`
  );
  lines.push('');

  if (!report.queueEnabled) {
    lines.push(
      `> ℹ️ Merge Queue is not enabled on \`${MarkdownFormatter.sanitizeCode(report.branch)}\`. Candidate was checked against the base branch only.`
    );
    lines.push('');
  }

  if (report.blockingReasons.length > 0) {
    lines.push('### Blocking Reasons');
    lines.push('');
    for (const reason of report.blockingReasons) {
      lines.push(`- ${MarkdownFormatter.sanitize(reason)}`);
    }
    lines.push('');
  }

  if (report.pairwiseChecks.length > 0) {
    lines.push('### Active Merge Queue Pairwise Checks');
    lines.push('');
    lines.push('| Position | Queued PR | Status | Conflicting Files |');
    lines.push('|---|---|---|---|');
    for (const check of report.pairwiseChecks) {
      const status =
        check.evaluation.status === 'clean'
          ? '✅ Clean'
          : check.evaluation.status === 'conflict'
            ? '💥 Conflict'
            : `⚠️ ${check.evaluation.status}`;
      const files =
        check.evaluation.status === 'conflict'
          ? Array.from(new Set(check.evaluation.conflicts.flatMap((c) => c.paths)))
              .map((f) => `\`${MarkdownFormatter.sanitizeCode(f)}\``)
              .join(', ')
          : '—';
      lines.push(`| ${check.position} | #${check.queuePrNumber} | ${status} | ${files} |`);
    }
    lines.push('');
  }

  if (report.cumulativeQueueEvaluation) {
    const cumStatus =
      report.cumulativeQueueEvaluation.status === 'clean'
        ? '✅ Clean'
        : report.cumulativeQueueEvaluation.status === 'conflict'
          ? '💥 Conflict (cooperative non-transitive)'
          : `⚠️ ${report.cumulativeQueueEvaluation.status}`;
    lines.push(`**Cumulative Queue Tail Check:** ${cumStatus}`);
  }

  return lines.join('\n');
}
