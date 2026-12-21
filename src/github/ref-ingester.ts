import type { GitRunner } from '../core/git-runner.js';
import type { PullRequestRef } from '../types.js';

export const TRIAGE_REF_ROOT = 'refs/triage/';
export const TRIAGE_PR_REF_PREFIX = 'refs/triage/pr/';

export interface RefMismatch {
  prNumber: number;
  refName: string;
  expectedSha: string;
  actualSha: string;
}

export interface IngestRefsOptions {
  /** Git remote name to fetch from (defaults to 'origin'). */
  remote?: string;
  /**
   * When true (CI mode), if the repository is shallow, runs
   * `git fetch --unshallow --filter=blob:none <remote>` before fetching PR refs.
   * When false (CLI mode), `--filter` is NEVER passed to the user's repository.
   */
  ciMode?: boolean;
}

export interface IngestRefsResult {
  fetchedCount: number;
  /** Map from PR number to actual fetched commit SHA under refs/triage/pr/<n>. */
  refs: Map<number, string>;
  /** PRs whose local ref SHA differs from GraphQL headSha (force-push race). */
  mismatches: RefMismatch[];
  /** Whether the repository was shallow before ingestion. */
  wasShallow: boolean;
  /** Whether unshallow was executed (only possible when ciMode is true). */
  unshallowed: boolean;
}

function validateRemote(remote: string): string {
  const trimmed = remote.trim();
  if (!trimmed) {
    throw new Error('Git remote name cannot be empty');
  }
  if (trimmed.startsWith('-') || /[\r\n\0]/.test(trimmed)) {
    throw new Error(`Invalid git remote name: "${trimmed}"`);
  }
  return trimmed;
}

function validatePrNumber(prNumber: number): void {
  if (!Number.isSafeInteger(prNumber) || prNumber <= 0) {
    throw new Error(`Invalid PR number for refspec: ${String(prNumber)}`);
  }
}

function normalizeTriagePrefix(prefix: string): string {
  if (prefix === 'refs/triage') {
    return TRIAGE_REF_ROOT;
  }
  if (!prefix.startsWith(TRIAGE_REF_ROOT)) {
    throw new Error(
      `Refusing to clean up refs outside "${TRIAGE_REF_ROOT}" (got "${prefix}")`
    );
  }
  return prefix;
}

export function triagePrRefName(prNumber: number): string {
  validatePrNumber(prNumber);
  return `${TRIAGE_PR_REF_PREFIX}${prNumber}`;
}

/**
 * Builds explicit per-PR refspecs (`+refs/pull/<n>/head:refs/triage/pr/<n>`).
 * Never emits wildcard refspecs such as `+refs/pull/*`.
 */
export function buildPrRefspecs(prs: ReadonlyArray<Pick<PullRequestRef, 'number'>>): string[] {
  const seen = new Set<number>();
  const refspecs: string[] = [];

  for (const pr of prs) {
    validatePrNumber(pr.number);
    if (seen.has(pr.number)) continue;
    seen.add(pr.number);
    refspecs.push(`+refs/pull/${pr.number}/head:${TRIAGE_PR_REF_PREFIX}${pr.number}`);
  }

  return refspecs;
}

/**
 * Detects whether the repository is a shallow clone via `git rev-parse --is-shallow-repository`.
 */
export async function isShallowRepository(runner: GitRunner): Promise<boolean> {
  const result = await runner.exec(['rev-parse', '--is-shallow-repository'], {
    useSandbox: false,
  });

  if (result.exitCode !== 0) {
    throw new Error(
      `Failed to check shallow repository status (exit ${result.exitCode}): ${result.stderr.trim()}`
    );
  }

  return result.stdout.trim() === 'true';
}

/**
 * Unshallows a CI checkout using `--filter=blob:none`.
 * Must ONLY be called in CI mode; never call this on a user's local clone.
 * Runs with `useSandbox: false` because `--unshallow` mutates `.git/shallow`.
 */
export async function unshallowRepository(
  runner: GitRunner,
  remote = 'origin'
): Promise<void> {
  const validRemote = validateRemote(remote);
  const result = await runner.exec(
    ['fetch', '--unshallow', '--filter=blob:none', '--', validRemote],
    { useSandbox: false }
  );

  if (result.exitCode !== 0) {
    throw new Error(
      `Failed to unshallow repository from "${validRemote}" (exit ${result.exitCode}): ${result.stderr.trim()}`
    );
  }
}

/**
 * Fetches explicit PR head refs into `refs/triage/pr/<n>` via `git fetch --no-tags --stdin`,
 * then verifies every local ref SHA matches the expected GraphQL `headSha`.
 *
 * Force-push mismatches are reported in `result.mismatches` and `result.refs` always
 * contains the actual local ref SHAs.
 */
export async function ingestRefs(
  runner: GitRunner,
  prs: ReadonlyArray<PullRequestRef>,
  options: IngestRefsOptions = {}
): Promise<IngestRefsResult> {
  const remote = validateRemote(options.remote ?? 'origin');
  const ciMode = options.ciMode ?? false;

  const wasShallow = await isShallowRepository(runner);
  let unshallowed = false;

  if (wasShallow && ciMode) {
    await unshallowRepository(runner, remote);
    unshallowed = true;
  }

  if (prs.length === 0) {
    return {
      fetchedCount: 0,
      refs: new Map(),
      mismatches: [],
      wasShallow,
      unshallowed,
    };
  }

  const refspecs = buildPrRefspecs(prs);
  const fetchResult = await runner.exec(
    ['fetch', '--no-tags', '--no-write-fetch-head', '--stdin', '--', remote],
    { stdin: `${refspecs.join('\n')}\n` }
  );

  if (fetchResult.exitCode !== 0) {
    throw new Error(
      `Failed to fetch PR refs from "${remote}" (exit ${fetchResult.exitCode}): ${fetchResult.stderr.trim()}`
    );
  }

  const forEachResult = await runner.exec([
    'for-each-ref',
    '--format=%(objectname) %(refname)',
    TRIAGE_PR_REF_PREFIX,
  ]);

  if (forEachResult.exitCode !== 0) {
    throw new Error(
      `Failed to read local triage refs (exit ${forEachResult.exitCode}): ${forEachResult.stderr.trim()}`
    );
  }

  const localRefs = new Map<string, string>();
  for (const line of forEachResult.stdout.split(/\r?\n/)) {
    if (!line) continue;
    const spaceIdx = line.indexOf(' ');
    if (spaceIdx === -1) continue;
    const sha = line.slice(0, spaceIdx);
    const refName = line.slice(spaceIdx + 1);
    localRefs.set(refName, sha);
  }

  const refs = new Map<number, string>();
  const mismatches: RefMismatch[] = [];
  const verifiedPrs = new Set<number>();

  for (const pr of prs) {
    if (verifiedPrs.has(pr.number)) continue;
    verifiedPrs.add(pr.number);

    const refName = triagePrRefName(pr.number);
    const actualSha = localRefs.get(refName);
    if (!actualSha) {
      throw new Error(`Expected fetched ref "${refName}" is missing after git fetch`);
    }

    refs.set(pr.number, actualSha);
    if (actualSha !== pr.headSha) {
      mismatches.push({
        prNumber: pr.number,
        refName,
        expectedSha: pr.headSha,
        actualSha,
      });
    }
  }

  return {
    fetchedCount: refspecs.length,
    refs,
    mismatches,
    wasShallow,
    unshallowed,
  };
}

/**
 * Removes all refs under `refs/triage/` (safe and idempotent for use in `finally` blocks).
 */
export async function cleanupRefs(
  runner: GitRunner,
  prefix: string = TRIAGE_REF_ROOT
): Promise<number> {
  const normalizedPrefix = normalizeTriagePrefix(prefix);

  const listResult = await runner.exec(
    ['for-each-ref', '--format=%(refname)', normalizedPrefix],
    { useSandbox: false }
  );

  if (listResult.exitCode !== 0) {
    throw new Error(
      `Failed to list refs under "${normalizedPrefix}" (exit ${listResult.exitCode}): ${listResult.stderr.trim()}`
    );
  }

  const refNames = listResult.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && line.startsWith(TRIAGE_REF_ROOT));

  if (refNames.length === 0) {
    return 0;
  }

  const stdinPayload = refNames.map((ref) => `delete ${ref}\0\0`).join('');
  const updateResult = await runner.exec(['update-ref', '-z', '--stdin'], {
    stdin: stdinPayload,
    useSandbox: false,
  });

  if (updateResult.exitCode !== 0) {
    throw new Error(
      `Failed to delete triage refs (exit ${updateResult.exitCode}): ${updateResult.stderr.trim()}`
    );
  }

  return refNames.length;
}
