import type { MergeMethod } from '../types.js';
import type { GitRunner } from './git-runner.js';

export const REBASE_WARNING =
  'Rebase is checked as a merge. GitHub also needs to replay the commits of each pull request one by one, and that ' +
  'can conflict even when the merge does not: the page of the pull request says so.';

/**
 * Records a clean merge as the commit GitHub would create, so that the next merge sees the same history.
 *
 * A merge commit keeps the PR's own commits as a parent: a PR stacked on it merges cleanly afterwards.
 * A squash drops them, and the stacked PR has to be reconciled again. A rebase re-creates the commits,
 * but the next rebase recognises them and skips them, so it behaves like a merge commit here.
 */
export function landPullRequest(
  runner: GitRunner,
  method: MergeMethod,
  { onto, head, treeOid, prNumber }: { onto: string; head: string; treeOid: string; prNumber: number },
  timeout?: number
): Promise<string> {
  const parents = method === 'squash' ? [onto] : [onto, head];
  return runner.commitTree(treeOid, parents, `Land #${prNumber}`, timeout);
}
