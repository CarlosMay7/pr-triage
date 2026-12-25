import type { PullRequestRef } from '../types.js';
import { queryGitHub, readAllPages, type Connection, type GitHubRepository } from './api.js';

export interface PullRequestNode {
  number: number;
  title: string;
  author: { login: string } | null;
  headRepository: { nameWithOwner: string } | null;
  headRepositoryOwner: { login: string } | null;
  headRefName: string;
  headRefOid: string;
  baseRefName: string;
  isDraft: boolean;
  updatedAt: string;
}

export const PR_FIELDS = `
fragment PrFields on PullRequest {
  number
  title
  author { login }
  headRepository { nameWithOwner }
  headRepositoryOwner { login }
  headRefName
  headRefOid
  baseRefName
  isDraft
  updatedAt
}`;

export const OPEN_PULL_REQUESTS_QUERY = `
query OpenPullRequests($owner: String!, $repo: String!, $after: String, $baseRefName: String) {
  repository(owner: $owner, name: $repo) {
    pullRequests(
      states: OPEN
      first: 100
      after: $after
      baseRefName: $baseRefName
      orderBy: { field: UPDATED_AT, direction: DESC }
    ) {
      pageInfo { hasNextPage endCursor }
      nodes { ...PrFields }
    }
  }
}
${PR_FIELDS}`;

export const PULL_REQUEST_QUERY = `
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
    number: node.number,
    title: node.title,
    author: node.author?.login ?? null,
    headRepo: node.headRepository?.nameWithOwner ?? `${node.headRepositoryOwner?.login ?? 'unknown'}/<deleted>`,
    headRefName: node.headRefName,
    headSha: node.headRefOid,
    baseRefName: node.baseRefName,
    draft: node.isDraft,
    updatedAt: node.updatedAt,
  };
}

/** Open PRs, optionally only those that target one of `baseRefs`. */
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
