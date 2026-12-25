import type { BaseBranch } from './core/analyzer.js';
import { GitRunner } from './core/git-runner.js';
import { GitSandbox } from './core/git-sandbox.js';
import type { GitHubClient } from './github/api.js';
import { GitRemote } from './github/remote.js';
import { mayBeGitHub } from './github/repository.js';
import type { PullRequestRef } from './types.js';

export interface SessionOptions {
  owner: string;
  repo: string;
  /** Any directory of the local clone (defaults to process.cwd()). */
  repoDir?: string;
  /** Remote that points to owner/repo (defaults to 'origin'). */
  remote?: string;
  /** Completes a shallow clone first. It changes the clone, so it is meant for CI checkouts. */
  ciMode?: boolean;
}

/** Everything a mode needs from Git, valid only while its callback runs. */
export interface TriageSession {
  runner: GitRunner;
  sandbox: GitSandbox;
  gitVersion: string;
  /**
   * Downloads the PRs and the current tip of the base branches. Returns the PRs with the heads that were
   * really downloaded, and the bases that exist on the remote.
   */
  load(prs: PullRequestRef[], baseRefNames: string[]): Promise<{ prs: PullRequestRef[]; bases: Map<string, BaseBranch> }>;
}

/**
 * Runs one mode against an isolated view of the clone. New objects go to a temporary store that is deleted at
 * the end, and nothing is written to the clone, so there is nothing to repair if the process dies.
 */
export async function withTriageSession<T>(
  options: SessionOptions & Pick<GitHubClient, 'graphqlUrl'>,
  mode: (session: TriageSession) => Promise<T>
): Promise<T> {
  const sandbox = new GitSandbox(options.repoDir ?? process.cwd());
  const onSignal = (signal: NodeJS.Signals): void => {
    sandbox.dispose();
    // This handler has just been removed: without others, sending the signal again ends the process as usual
    if (process.listenerCount(signal) === 0) process.kill(process.pid, signal);
  };
  process.once('SIGINT', onSignal).once('SIGTERM', onSignal);

  try {
    const runner = new GitRunner(sandbox);
    const gitVersion = await runner.getVersion();
    const remote = new GitRemote(runner, options.remote ?? 'origin');
    await checkRepository(remote, options);
    if (await remote.isShallow()) {
      if (!options.ciMode) {
        throw new Error(
          'This clone is shallow: without all the history, the result of a merge can be wrong. ' +
            'Run `git fetch --unshallow`, or use --ci to do it automatically.'
        );
      }
      await remote.unshallow();
    }

    return await mode({
      runner,
      sandbox,
      gitVersion,
      async load(prs, baseRefNames) {
        const tips = await remote.branchTips(baseRefNames);
        const loaded = await downloadHeads(remote, prs, [...tips.values()]);
        const bases = new Map<string, BaseBranch>();
        for (const [refName, sha] of tips) {
          const res = await runner.exec(['rev-parse', '--verify', `${sha}^{tree}`]);
          if (res.exitCode !== 0) throw new Error(`Could not read "${refName}": ${res.stderr.trim()}`);
          bases.set(refName, { refName, sha, treeOid: res.stdout.trim() });
        }
        return { prs: loaded, bases };
      },
    });
  } finally {
    process.off('SIGINT', onSignal).off('SIGTERM', onSignal);
    sandbox.dispose();
  }
}

/** The PRs of one repository and the branches of another one, like a fork, would give wrong verdicts. */
async function checkRepository(
  remote: GitRemote,
  options: SessionOptions & Pick<GitHubClient, 'graphqlUrl'>
): Promise<void> {
  const found = await remote.repository();
  if (!found) return;
  if (!options.graphqlUrl && !mayBeGitHub(found.host)) {
    throw new Error(
      `Remote "${remote.name}" is on ${found.host}, not on github.com. For GitHub Enterprise Server, ` +
        `set GITHUB_GRAPHQL_URL=https://${found.host}/api/graphql.`
    );
  }
  const [expected, actual] = [`${options.owner}/${options.repo}`, `${found.owner}/${found.repo}`];
  if (expected.toLowerCase() !== actual.toLowerCase()) {
    throw new Error(
      `Remote "${remote.name}" points to ${actual}, not to ${expected}. ` +
        `Use --remote with the name of the remote for ${expected}.`
    );
  }
}

async function downloadHeads(remote: GitRemote, prs: PullRequestRef[], baseShas: string[]): Promise<PullRequestRef[]> {
  try {
    await remote.fetch([...baseShas, ...prs.map((pr) => pr.headSha)]);
    return prs;
  } catch (err) {
    // The server drops the old commit after a force-push: retry with the heads it has now
    const heads = await remote.pullRequestHeads(prs.map((pr) => pr.number)).catch(() => {
      throw err;
    });
    const current = prs.map((pr) => ({ ...pr, headSha: heads.get(pr.number) ?? pr.headSha }));
    if (current.every((pr, i) => pr.headSha === prs[i].headSha)) throw err;
    await remote.fetch([...baseShas, ...current.map((pr) => pr.headSha)]);
    return current;
  }
}
