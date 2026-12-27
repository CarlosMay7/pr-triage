import type { MergeMethod, PullRequestRef } from '../types.js';
import { queryGitHub, readAllPages, type Connection, type GitHubRepository } from './api.js';
import { PR_FIELDS, toPullRequestRef, type PullRequestNode } from './pull-requests.js';

export interface MergeQueueEntry {
  position: number;
  state: string;
  pr: PullRequestRef;
}

export interface MergeQueue {
  /** Undefined when GitHub does not say. */
  mergeMethod?: MergeMethod;
  /** In queue order. */
  entries: MergeQueueEntry[];
}

interface QueueNode {
  configuration: { mergeMethod: string | null } | null;
  entries: Connection<{ position: number; state: string; pullRequest: PullRequestNode | null }> | null;
}

const MERGE_QUEUE_QUERY = `
query MergeQueue($owner: String!, $repo: String!, $branch: String!, $after: String) {
  repository(owner: $owner, name: $repo) {
    mergeQueue(branch: $branch) {
      configuration { mergeMethod }
      entries(first: 100, after: $after) {
        pageInfo { hasNextPage endCursor }
        nodes {
          position
          state
          pullRequest { ...PrFields }
        }
      }
    }
  }
}
${PR_FIELDS}`;

/** The merge queue of a branch, or null when the branch does not have one. */
export async function fetchMergeQueue(github: GitHubRepository, branch: string): Promise<MergeQueue | null> {
  const { owner, repo } = github;
  let queue: QueueNode | null = null;
  const nodes = await readAllPages(async (after) => {
    const data = await queryGitHub<{ repository: { mergeQueue: QueueNode | null } | null }>(
      github,
      MERGE_QUEUE_QUERY,
      { owner, repo, branch, after }
    );
    if (!data.repository) throw new Error(`Repository "${owner}/${repo}" not found, or the token cannot read it`);
    queue = data.repository.mergeQueue;
    // An incomplete queue would give a green light to a PR that conflicts with what is missing
    if (queue && !queue.entries) throw new Error(`GitHub does not say what is in the merge queue of "${branch}"`);
    return queue?.entries ?? null;
  });
  if (!queue) return null;

  const mergeMethod = (queue as QueueNode).configuration?.mergeMethod?.toLowerCase() as MergeMethod | undefined;
  const entries = nodes.map(({ position, state, pullRequest }) => {
    if (!pullRequest) throw new Error(`GitHub does not say which PR is in position ${position} of the merge queue`);
    return { position, state, pr: toPullRequestRef(pullRequest) };
  });
  return { mergeMethod, entries: entries.sort((a, b) => a.position - b.position) };
}
