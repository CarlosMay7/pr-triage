import type { BaseBranch } from './core/context.js';
import { GitRunner } from './core/git-runner.js';
import { GitSandbox } from './core/git-sandbox.js';
import type { GitHubClient } from './github/api.js';
import { GitRemote } from './github/remote.js';
import { hidePassword, mayBeGitHub, parseRemoteUrl, type RepoSlug } from './github/repository.js';
import type { PullRequestRef } from './types.js';

export const DEFAULT_TIME_BUDGET_MS = 60_000;

export const REBASE_WARNING =
  'Rebase is checked as a merge. GitHub also needs to replay the commits of each pull request one by one, and that ' +
  'can conflict even when the merge does not: the page of the pull request says so.';

/** The options that both commands have. */
export interface SessionOptions extends GitHubClient {
  /** Defaults to the repository of the remote. */
  repository?: RepoSlug;
  /** Any directory of the local clone (defaults to process.cwd()). */
  repoDir?: string;
  /** Remote that points to the repository (defaults to 'origin'). */
  remote?: string;
  /** Completes a shallow clone first. It changes the clone, so it is meant for CI checkouts. */
  ciMode?: boolean;
  /**
   * Time for the merges, in milliseconds. The commits are downloaded before, but in a partial clone Git
   * downloads the files that it needs while it merges.
   */
  timeBudgetMs?: number;
}

/** Everything a mode needs from Git, valid only while its callback runs. */
export interface TriageSession {
  runner: GitRunner;
  sandbox: GitSandbox;
  gitVersion: string;
  repository: RepoSlug;
  /**
   * Downloads the PRs and the current tip of the base branches. Returns the PRs with the heads that were
   * really downloaded, and the bases that exist on the remote.
   */
  load(prs: PullRequestRef[], baseRefNames: string[]): Promise<{ prs: PullRequestRef[]; bases: Map<string, BaseBranch> }>;
}

const SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;

/**
 * Runs one mode against an isolated view of the clone. New objects go to a temporary store that is deleted at
 * the end, and nothing is written to the clone, so there is nothing to repair if the process dies.
 */
export async function withTriageSession<T>(
  options: SessionOptions,
  mode: (session: TriageSession) => Promise<T>
): Promise<T> {
  const sandbox = new GitSandbox(options.repoDir ?? process.cwd());
  const onSignal = (signal: NodeJS.Signals): void => {
    sandbox.dispose();
    // This handler has just been removed: without others, sending the signal again ends the process as usual
    if (process.listenerCount(signal) === 0) process.kill(process.pid, signal);
  };
  for (const signal of SIGNALS) process.once(signal, onSignal);

  try {
    const runner = new GitRunner(sandbox);
    const gitVersion = await runner.getVersion();
    const remote = new GitRemote(runner, options.remote ?? 'origin');
    const repository = await resolveRepository(remote, options);
    if (await remote.isShallow()) {
      if (!options.ciMode) {
        throw new Error(
          'This clone is shallow: without all the history, the result of a merge can be wrong. ' +
            'Run `git fetch --unshallow` or, in a CI job, use --ci.'
        );
      }
      await remote.unshallow();
    }

    return await mode({
      runner,
      sandbox,
      gitVersion,
      repository,
      async load(prs, baseRefNames) {
        const tips = await remote.branchTips(baseRefNames);
        const loaded = await downloadHeads(remote, prs, [...tips.values()]);
        const bases = new Map<string, BaseBranch>();
        for (const [refName, sha] of tips) {
          // Read from the commit: `<sha>^{tree}` would download the tree in a clone without trees
          const treeOid = await runner.read(['rev-list', '--no-walk', '--no-commit-header', '--format=%T', sha]);
          bases.set(refName, { refName, sha, treeOid: treeOid.trim() });
        }
        return { prs: loaded, bases };
      },
    });
  } finally {
    sandbox.dispose(); // first, so that a signal cannot leave it half done
    for (const signal of SIGNALS) process.off(signal, onSignal);
  }
}

/** The PRs of one repository and the branches of another one, like a fork, would give wrong verdicts. */
async function resolveRepository(remote: GitRemote, { repository, graphqlUrl }: SessionOptions): Promise<RepoSlug> {
  const url = await remote.url();
  const found = parseRemoteUrl(url);
  if (!found) {
    if (repository) return repository;
    throw new Error(`Could not tell the repository from the URL of "${remote.name}" (${hidePassword(url)}). Use --repo.`);
  }
  if (!graphqlUrl && !mayBeGitHub(found.host)) {
    throw new Error(
      `Remote "${remote.name}" is on ${found.host}, not on github.com. ` +
        'If it is a GitHub Enterprise Server, set GITHUB_GRAPHQL_URL: see --help.'
    );
  }
  const { owner, repo } = found;
  if (!repository) return { owner, repo };
  const [expected, actual] = [`${repository.owner}/${repository.repo}`, `${owner}/${repo}`];
  if (expected.toLowerCase() !== actual.toLowerCase()) {
    throw new Error(
      `Remote "${remote.name}" points to ${actual}, not to ${expected}. ` +
        `Use --remote with the name of the remote for ${expected}.`
    );
  }
  return repository;
}

async function downloadHeads(remote: GitRemote, prs: PullRequestRef[], baseShas: string[]): Promise<PullRequestRef[]> {
  try {
    await remote.fetch([...baseShas, ...prs.map((pr) => pr.headSha)]);
    return prs;
  } catch (err) {
    // The server drops the old commit after a force-push: retry with the heads it has now
    const heads = await remote.pullRequestHeads(prs.map((pr) => pr.prNumber)).catch(() => {
      throw err;
    });
    const current = prs.map((pr) => ({ ...pr, headSha: heads.get(pr.prNumber) ?? pr.headSha }));
    if (current.every((pr, i) => pr.headSha === prs[i].headSha)) throw err;
    await remote.fetch([...baseShas, ...current.map((pr) => pr.headSha)]);
    return current;
  }
}
