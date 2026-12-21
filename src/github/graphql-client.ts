import type { PullRequestRef } from '../types.js';

export const DEFAULT_GITHUB_GRAPHQL_ENDPOINT = 'https://api.github.com/graphql';
export const DEFAULT_PAGE_SIZE = 100;

export interface FetchOpenPullRequestsOptions {
  owner: string;
  repo: string;
  token: string;
  /** Optional list of base branch names to filter open PRs by. */
  baseRefs?: string[];
  /** Injectable fetch implementation for testing without network access. */
  fetch?: typeof globalThis.fetch;
  /** Override GraphQL endpoint (defaults to GitHub.com). */
  endpoint?: string;
  /** Number of PRs per page (1..100, defaults to 100). */
  pageSize?: number;
  /** User-Agent header sent to GitHub GraphQL API. */
  userAgent?: string;
  /** Optional abort signal for request cancellation. */
  signal?: AbortSignal;
}

interface GraphQLPageInfo {
  hasNextPage: boolean;
  endCursor: string | null;
}

interface GraphQLCommitNode {
  commit: {
    oid: string;
    statusCheckRollup?: {
      state: string;
    } | null;
  } | null;
}

interface GraphQLPullRequestNode {
  number: number;
  title: string;
  author: { login: string } | null;
  headRepository: { nameWithOwner: string } | null;
  headRepositoryOwner?: { login: string } | null;
  headRefName: string;
  headRefOid: string;
  baseRefName: string;
  baseRefOid: string;
  isDraft: boolean;
  updatedAt: string;
  commits?: {
    nodes: Array<GraphQLCommitNode | null> | null;
  } | null;
}

interface GraphQLErrorItem {
  message: string;
  type?: string;
  path?: Array<string | number>;
}

interface GraphQLResponse {
  data?: {
    repository?: {
      pullRequests?: {
        pageInfo: GraphQLPageInfo;
        nodes: Array<GraphQLPullRequestNode | null> | null;
      } | null;
    } | null;
  } | null;
  errors?: GraphQLErrorItem[];
}

export const FETCH_OPEN_PULL_REQUESTS_QUERY = `
query FetchOpenPullRequests(
  $owner: String!
  $repo: String!
  $first: Int!
  $after: String
  $baseRefName: String
) {
  repository(owner: $owner, name: $repo) {
    pullRequests(
      states: OPEN
      first: $first
      after: $after
      baseRefName: $baseRefName
      orderBy: { field: UPDATED_AT, direction: DESC }
    ) {
      pageInfo {
        hasNextPage
        endCursor
      }
      nodes {
        number
        title
        author {
          login
        }
        headRepository {
          nameWithOwner
        }
        headRepositoryOwner {
          login
        }
        headRefName
        headRefOid
        baseRefName
        baseRefOid
        isDraft
        updatedAt
        commits(last: 1) {
          nodes {
            commit {
              oid
              statusCheckRollup {
                state
              }
            }
          }
        }
      }
    }
  }
}
`.trim();

function isOptionalCiForbiddenError(error: GraphQLErrorItem): boolean {
  if (error.type !== 'FORBIDDEN' && error.type !== 'INSUFFICIENT_SCOPES') {
    return false;
  }
  if (!error.path || error.path.length === 0) {
    return false;
  }
  return error.path.includes('statusCheckRollup') || error.path.includes('checkSuites');
}

function mapPullRequestNode(node: GraphQLPullRequestNode): PullRequestRef {
  const headRepo =
    node.headRepository?.nameWithOwner ??
    (node.headRepositoryOwner?.login
      ? `${node.headRepositoryOwner.login}/<deleted>`
      : 'unknown/<deleted>');

  const lastCommit = node.commits?.nodes?.[0]?.commit;
  const lastCiCommitSha =
    lastCommit && lastCommit.statusCheckRollup != null ? lastCommit.oid : undefined;

  const pr: PullRequestRef = {
    number: node.number,
    title: node.title,
    author: node.author?.login ?? null,
    headRepo,
    headRefName: node.headRefName,
    headSha: node.headRefOid,
    baseRefName: node.baseRefName,
    baseSha: node.baseRefOid,
    draft: node.isDraft,
    updatedAt: node.updatedAt,
  };

  if (lastCiCommitSha) {
    pr.lastCiCommitSha = lastCiCommitSha;
  }

  return pr;
}

/**
 * Fetches all open Pull Requests for a GitHub repository via GraphQL with pagination.
 *
 * Uses an injectable `fetch` function (defaults to `globalThis.fetch`) so callers and
 * tests require no third-party HTTP dependencies or live network access.
 */
export async function fetchOpenPullRequests(
  options: FetchOpenPullRequestsOptions
): Promise<PullRequestRef[]> {
  const owner = options.owner.trim();
  const repo = options.repo.trim();
  const token = options.token.trim();

  if (!owner) {
    throw new Error('owner is required to fetch open pull requests');
  }
  if (!repo) {
    throw new Error('repo is required to fetch open pull requests');
  }
  if (!token) {
    throw new Error('token is required to fetch open pull requests');
  }

  const fetchImpl = options.fetch ?? globalThis.fetch;
  if (typeof fetchImpl !== 'function') {
    throw new Error('No fetch implementation available');
  }

  const endpoint = options.endpoint ?? DEFAULT_GITHUB_GRAPHQL_ENDPOINT;
  const pageSize = options.pageSize ?? DEFAULT_PAGE_SIZE;
  if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > 100) {
    throw new Error(`pageSize must be an integer between 1 and 100 (got ${pageSize})`);
  }

  const userAgent = options.userAgent ?? 'pr-triage';
  const normalizedBaseRefs = options.baseRefs?.filter((b) => b.length > 0);
  const baseRefSet =
    normalizedBaseRefs && normalizedBaseRefs.length > 0 ? new Set(normalizedBaseRefs) : null;
  const serverBaseRefName =
    normalizedBaseRefs && normalizedBaseRefs.length === 1 ? normalizedBaseRefs[0] : null;

  const results: PullRequestRef[] = [];
  let cursor: string | null = null;
  let hasNextPage = true;

  while (hasNextPage) {
    const response = await fetchImpl(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        Authorization: `Bearer ${token}`,
        'User-Agent': userAgent,
      },
      body: JSON.stringify({
        query: FETCH_OPEN_PULL_REQUESTS_QUERY,
        variables: {
          owner,
          repo,
          first: pageSize,
          after: cursor,
          baseRefName: serverBaseRefName,
        },
      }),
      signal: options.signal,
    });

    if (!response.ok) {
      const bodyText = await response.text().catch(() => '');
      const detail = bodyText ? `: ${bodyText.slice(0, 500)}` : '';
      throw new Error(
        `GitHub GraphQL request failed (${response.status} ${response.statusText})${detail}`
      );
    }

    const payload = (await response.json()) as GraphQLResponse;
    const pullRequests = payload.data?.repository?.pullRequests;

    if (payload.errors && payload.errors.length > 0) {
      const fatalErrors =
        pullRequests != null
          ? payload.errors.filter((e) => !isOptionalCiForbiddenError(e))
          : payload.errors;

      if (fatalErrors.length > 0) {
        const messages = fatalErrors.map((e) => e.message).join('; ');
        throw new Error(`GitHub GraphQL returned errors: ${messages}`);
      }
    }

    if (!payload.data?.repository || !pullRequests) {
      throw new Error(`Repository "${owner}/${repo}" not found or inaccessible via GraphQL`);
    }

    for (const node of pullRequests.nodes ?? []) {
      if (!node) continue;
      if (baseRefSet && !baseRefSet.has(node.baseRefName)) continue;
      results.push(mapPullRequestNode(node));
    }

    hasNextPage = Boolean(pullRequests.pageInfo.hasNextPage);
    if (hasNextPage) {
      const nextCursor = pullRequests.pageInfo.endCursor;
      if (!nextCursor || nextCursor === cursor) {
        throw new Error(
          'GitHub GraphQL pagination aborted: hasNextPage is true but endCursor is missing or did not advance'
        );
      }
      cursor = nextCursor;
    }
  }

  return results;
}
