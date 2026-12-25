import { assertValidGitRef } from './core/batch-merge.js';
import { GitRunner, type GitVersionInfo } from './core/git-runner.js';
import { GitSandbox } from './core/git-sandbox.js';
import { cleanupRefs, ingestRefs, type RefMismatch } from './github/index.js';
import type { PullRequestRef } from './types.js';

export interface SessionOptions {
  /** Local repository directory (defaults to process.cwd()). */
  repoDir?: string;
  /** Git remote name to fetch PR refs from (defaults to 'origin'). */
  remote?: string;
  /** Enable CI mode (unshallows shallow checkouts with --filter=blob:none). */
  ciMode?: boolean;
  /** Optional callback notified when a force-push mismatch is detected during ref ingestion. */
  onRefMismatches?: (mismatches: RefMismatch[]) => void;
}

/** Everything a mode needs from Git, valid only while its callback runs. */
export interface TriageSession {
  runner: GitRunner;
  sandbox: GitSandbox;
  git: GitVersionInfo;
  /** Fetches the PR heads and returns the PRs with the SHAs that were really fetched. */
  ingest(prs: PullRequestRef[]): Promise<PullRequestRef[]>;
  /** Ref to use for a base branch: the local branch if there is one, else the remote-tracking one. */
  resolveBaseRef(branch: string): Promise<string>;
}

/** Opens an isolated session, runs `mode` in it and always cleans up refs and temporary objects. */
export async function withTriageSession<T>(
  options: SessionOptions,
  mode: (session: TriageSession) => Promise<T>
): Promise<T> {
  const repoDir = options.repoDir ?? process.cwd();
  const remote = options.remote ?? 'origin';
  const sandbox = new GitSandbox({ repoDir });
  const runner = new GitRunner(repoDir, sandbox);
  let failed = true;

  try {
    const result = await mode({
      runner,
      sandbox,
      git: await runner.getVersion(),
      async ingest(prs) {
        const { mismatches, refs } = await ingestRefs(runner, prs, { remote, ciMode: options.ciMode ?? false });
        if (mismatches.length === 0) return prs;
        options.onRefMismatches?.(mismatches);
        return prs.map((pr) => ({ ...pr, headSha: refs.get(pr.number) ?? pr.headSha }));
      },
      async resolveBaseRef(branch) {
        assertValidGitRef(branch, 'baseRefName');
        assertValidGitRef(remote, 'remote');
        for (const ref of [branch, `refs/remotes/${remote}/${branch}`]) {
          if ((await runner.exec(['rev-parse', '--verify', `${ref}^{commit}`])).exitCode === 0) return ref;
        }
        return branch;
      },
    });
    failed = false;
    return result;
  } finally {
    try {
      await cleanupRefs(runner);
    } catch (cleanupErr) {
      if (!failed) throw cleanupErr;
    } finally {
      sandbox.dispose();
    }
  }
}
