import type { PullRequestRef } from '../types.js';
import { queryGitHub, readAllPages, type Connection, type GitHubRepository } from './api.js';

export interface PullRequestNode {
  number: number;
  title: string;
  author: { login: string } | null;
  headRefName: string;
  headRefOid: string;
  baseRefName: string;
  isDraft: boolean;
  isCrossRepository: boolean;
  updatedAt: string;
}

export const PR_FIELDS = `
fragment PrFields on PullRequest {
  number
  title
  author { login }
  headRefName
  headRefOid
  baseRefName
  isDraft
  isCrossRepository
  updatedAt
}`;

// Sorted by a date that never changes: a PR that is updated while the pages are read would move to another one
const OPEN_PULL_REQUESTS_QUERY = `
query OpenPullRequests($owner: String!, $repo: String!, $after: String, $baseRefName: String) {
  repository(owner: $owner, name: $repo) {
    pullRequests(
      states: OPEN
      first: 100
      after: $after
      baseRefName: $baseRefName
      orderBy: { field: CREATED_AT, direction: DESC }
    ) {
      pageInfo { hasNextPage endCursor }
      nodes { ...PrFields }
    }
  }
}
${PR_FIELDS}`;

const PULL_REQUEST_QUERY = `
query PullRequest($owner: String!, $repo: String!, $number: Int!) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      state
      ...PrFields
    }
  }
}
${PR_FIELDS}`;

export function toPullRequestRef(node: PullRequestNode): PullRequestRef {
  return {
    prNumber: node.number,
    title: node.title,
    author: node.author?.login ?? null,
    headRefName: node.headRefName,
    headSha: node.headRefOid,
    baseRefName: node.baseRefName,
    isDraft: node.isDraft,
    isFromFork: node.isCrossRepository,
  };
}

/** Open PRs, the last ones to be updated first, and optionally only those that target one of `baseRefs`. */
export async function fetchOpenPullRequests(
  github: GitHubRepository,
  baseRefs: readonly string[] = []
): Promise<PullRequestRef[]> {
  const { owner, repo } = github;
  // GitHub can filter by one base branch only
  const baseRefName = baseRefs.length === 1 ? baseRefs[0] : null;
  const nodes = await readAllPages<PullRequestNode>(async (after) => {
    const data = await queryGitHub<{ repository: { pullRequests: Connection<PullRequestNode> } | null }>(
      github,
      OPEN_PULL_REQUESTS_QUERY,
      { owner, repo, after, baseRefName }
    );
    if (!data.repository) throw new Error(`Repository "${owner}/${repo}" not found, or the token cannot read it`);
    return data.repository.pullRequests;
  });
  return nodes
    .filter((node) => baseRefs.length === 0 || baseRefs.includes(node.baseRefName))
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    .map(toPullRequestRef);
}

export type PullRequestState = 'OPEN' | 'CLOSED' | 'MERGED';

export async function fetchPullRequest(
  github: GitHubRepository,
  number: number
): Promise<{ pr: PullRequestRef; state: PullRequestState }> {
  const { owner, repo } = github;
  const data = await queryGitHub<{
    repository: { pullRequest: (PullRequestNode & { state: PullRequestState }) | null } | null;
  }>(github, PULL_REQUEST_QUERY, { owner, repo, number });
  const node = data.repository?.pullRequest;
  if (!node) throw new Error(`Pull request #${number} not found in "${owner}/${repo}"`);
  return { pr: toPullRequestRef(node), state: node.state };
}
