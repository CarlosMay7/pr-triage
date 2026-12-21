import type { PullRequestRef } from '../types.js';
import {
  DEFAULT_GITHUB_GRAPHQL_ENDPOINT,
  DEFAULT_PAGE_SIZE,
} from './graphql-client.js';

export interface MergeQueueEntry {
  position: number;
  state: string;
  pr: PullRequestRef;
}

export interface MergeQueueSnapshot {
  enabled: boolean;
  branch: string;
  entries: MergeQueueEntry[];
}

export interface FetchMergeQueueEntriesOptions {
  owner: string;
  repo: string;
  branch: string;
  token: string;
  fetch?: typeof globalThis.fetch;
  endpoint?: string;
  pageSize?: number;
  userAgent?: string;
  signal?: AbortSignal;
}

export interface FetchPullRequestByNumberOptions {
  owner: string;
  repo: string;
  prNumber: number;
  token: string;
  fetch?: typeof globalThis.fetch;
  endpoint?: string;
  userAgent?: string;
  signal?: AbortSignal;
}

interface GraphQLPageInfo {
  hasNextPage: boolean;
  endCursor: string | null;
}

interface GraphQLPrFields {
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
}

interface GraphQLMergeQueueEntryNode {
  position: number;
  state: string;
  pullRequest: GraphQLPrFields | null;
}

interface GraphQLErrorItem {
  message: string;
  type?: string;
}

interface MergeQueueGraphQLResponse {
  data?: {
    repository?: {
      mergeQueue?: {
        entries?: {
          pageInfo: GraphQLPageInfo;
          nodes: Array<GraphQLMergeQueueEntryNode | null> | null;
        } | null;
      } | null;
    } | null;
  } | null;
  errors?: GraphQLErrorItem[];
}

interface SinglePrGraphQLResponse {
  data?: {
    repository?: {
      pullRequest?: GraphQLPrFields | null;
    } | null;
  } | null;
  errors?: GraphQLErrorItem[];
}

export const FETCH_MERGE_QUEUE_ENTRIES_QUERY = `
query FetchMergeQueueEntries(
  $owner: String!
  $repo: String!
  $branch: String!
  $first: Int!
  $after: String
) {
  repository(owner: $owner, name: $repo) {
    mergeQueue(branch: $branch) {
      entries(first: $first, after: $after) {
        pageInfo {
          hasNextPage
          endCursor
        }
        nodes {
          position
          state
          pullRequest {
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
          }
        }
      }
    }
  }
}
`.trim();

export const FETCH_PULL_REQUEST_BY_NUMBER_QUERY = `
query FetchPullRequestByNumber(
  $owner: String!
  $repo: String!
  $prNumber: Int!
) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $prNumber) {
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
    }
  }
}
`.trim();

function mapPrFields(node: GraphQLPrFields): PullRequestRef {
  const headRepo =
    node.headRepository?.nameWithOwner ??
    (node.headRepositoryOwner?.login
      ? `${node.headRepositoryOwner.login}/<deleted>`
      : 'unknown/<deleted>');

  return {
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
}

async function executeGraphQL<T>(
  endpoint: string,
  token: string,
  userAgent: string,
  query: string,
  variables: Record<string, unknown>,
  fetchImpl: typeof globalThis.fetch,
  signal?: AbortSignal
): Promise<T> {
  const response = await fetchImpl(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      Authorization: `Bearer ${token}`,
      'User-Agent': userAgent,
    },
    body: JSON.stringify({ query, variables }),
    signal,
  });

  if (!response.ok) {
    const bodyText = await response.text().catch(() => '');
    const detail = bodyText ? `: ${bodyText.slice(0, 500)}` : '';
    throw new Error(
      `GitHub GraphQL request failed (${response.status} ${response.statusText})${detail}`
    );
  }

  return (await response.json()) as T;
}

/**
 * Fetches metadata for a single Pull Request by number via GraphQL.
 */
export async function fetchPullRequestByNumber(
  options: FetchPullRequestByNumberOptions
): Promise<PullRequestRef> {
  const owner = options.owner.trim();
  const repo = options.repo.trim();
  const token = options.token.trim();

  if (!owner) throw new Error('owner is required to fetch pull request');
  if (!repo) throw new Error('repo is required to fetch pull request');
  if (!token) throw new Error('token is required to fetch pull request');
  if (!Number.isSafeInteger(options.prNumber) || options.prNumber < 1) {
    throw new Error(`prNumber must be a positive integer (got ${options.prNumber})`);
  }

  const fetchImpl = options.fetch ?? globalThis.fetch;
  if (typeof fetchImpl !== 'function') {
    throw new Error('No fetch implementation available');
  }

  const endpoint = options.endpoint ?? DEFAULT_GITHUB_GRAPHQL_ENDPOINT;
  const userAgent = options.userAgent ?? 'pr-triage';

  const payload = await executeGraphQL<SinglePrGraphQLResponse>(
    endpoint,
    token,
    userAgent,
    FETCH_PULL_REQUEST_BY_NUMBER_QUERY,
    { owner, repo, prNumber: options.prNumber },
    fetchImpl,
    options.signal
  );

  if (payload.errors && payload.errors.length > 0) {
    const messages = payload.errors.map((e) => e.message).join('; ');
    throw new Error(`GitHub GraphQL returned errors: ${messages}`);
  }

  if (!payload.data?.repository) {
    throw new Error(`Repository "${owner}/${repo}" not found or inaccessible via GraphQL`);
  }

  const prNode = payload.data.repository.pullRequest;
  if (!prNode) {
    throw new Error(`Pull request #${options.prNumber} not found in "${owner}/${repo}"`);
  }

  return mapPrFields(prNode);
}

/**
 * Fetches all Pull Requests currently queued in a GitHub Merge Queue for a target branch.
 * Returns `{ enabled: false, branch, entries: [] }` when the branch has no merge queue enabled.
 */
export async function fetchMergeQueueEntries(
  options: FetchMergeQueueEntriesOptions
): Promise<MergeQueueSnapshot> {
  const owner = options.owner.trim();
  const repo = options.repo.trim();
  const branch = options.branch.trim();
  const token = options.token.trim();

  if (!owner) throw new Error('owner is required to fetch merge queue entries');
  if (!repo) throw new Error('repo is required to fetch merge queue entries');
  if (!branch) throw new Error('branch is required to fetch merge queue entries');
  if (!token) throw new Error('token is required to fetch merge queue entries');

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
  const entries: MergeQueueEntry[] = [];
  const seenCursors = new Set<string>();
  let cursor: string | null = null;
  let hasNextPage = true;

  while (hasNextPage) {
    const afterCursor: string | null = cursor;
    const payload: MergeQueueGraphQLResponse = await executeGraphQL<MergeQueueGraphQLResponse>(
      endpoint,
      token,
      userAgent,
      FETCH_MERGE_QUEUE_ENTRIES_QUERY,
      { owner, repo, branch, first: pageSize, after: afterCursor },
      fetchImpl,
      options.signal
    );

    if (payload.errors && payload.errors.length > 0) {
      const messages = payload.errors.map((e) => e.message).join('; ');
      throw new Error(`GitHub GraphQL returned errors: ${messages}`);
    }

    if (!payload.data?.repository) {
      throw new Error(`Repository "${owner}/${repo}" not found or inaccessible via GraphQL`);
    }

    const mergeQueue = payload.data.repository.mergeQueue;
    if (mergeQueue == null) {
      return { enabled: false, branch, entries: [] };
    }

    const connection = mergeQueue.entries;
    if (!connection) {
      return { enabled: true, branch, entries: [] };
    }

    for (const node of connection.nodes ?? []) {
      if (!node || !node.pullRequest) continue;
      entries.push({
        position: node.position,
        state: node.state,
        pr: mapPrFields(node.pullRequest),
      });
    }

    hasNextPage = Boolean(connection.pageInfo.hasNextPage);
    if (hasNextPage) {
      const nextCursor = connection.pageInfo.endCursor;
      if (!nextCursor || seenCursors.has(nextCursor)) {
        throw new Error(
          'GitHub GraphQL pagination aborted: hasNextPage is true but endCursor is missing or repeated'
        );
      }
      seenCursors.add(nextCursor);
      cursor = nextCursor;
    }
  }

  entries.sort((a, b) => a.position - b.position);
  return { enabled: true, branch, entries };
}
