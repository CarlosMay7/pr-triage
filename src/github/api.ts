import type { RepoSlug } from './repository.js';

export const DEFAULT_GRAPHQL_URL = 'https://api.github.com/graphql';

const REQUEST_TIMEOUT_MS = 30_000;
const MAX_ATTEMPTS = 3;
/** A longer rate limit is reported instead of waited for. */
const MAX_WAIT_MS = 60_000;

export interface GitHubClient {
  token: string;
  /** GraphQL endpoint. GitHub Enterprise Server uses https://<host>/api/graphql. */
  graphqlUrl?: string;
  /** Replaces the global fetch in tests. */
  fetch?: typeof globalThis.fetch;
}

/** A repository and the credentials to read it. */
export type GitHubRepository = GitHubClient & RepoSlug;

/**
 * Sends one request, with a time limit and retries for the failures that go away by themselves.
 *
 * `safeToRepeat` must be false when a lost answer could mean that the change was made: repeating it would
 * make it twice.
 */
export async function requestGitHub(
  client: GitHubClient,
  url: string,
  { method, body, safeToRepeat = true }: { method: string; body?: unknown; safeToRepeat?: boolean }
): Promise<Response> {
  const send = client.fetch ?? globalThis.fetch;
  for (let attempt = 1; ; attempt++) {
    let failure: string;
    let waitMs: number | undefined;
    try {
      const response = await send(url, {
        method,
        headers: {
          Accept: 'application/vnd.github+json',
          Authorization: `Bearer ${client.token}`,
          'Content-Type': 'application/json',
          'User-Agent': 'pr-triage',
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (response.ok) return response;

      const text = (await response.text().catch(() => '')).slice(0, 500);
      failure = `${response.status} ${response.statusText}${text && `: ${text}`}`;
      const limitedForMs = rateLimitWait(response);
      if (limitedForMs !== undefined) waitMs = limitedForMs;
      else if (response.status >= 500 && safeToRepeat) waitMs = 1000 * attempt;
    } catch (err) {
      failure = describeNetworkError(err);
      if (safeToRepeat) waitMs = 1000 * attempt;
    }
    if (waitMs === undefined || waitMs > MAX_WAIT_MS || attempt === MAX_ATTEMPTS) {
      // An error about an invalid header includes its value
      throw new Error(`GitHub request failed (${method} ${url}): ${failure.replaceAll(client.token, '***')}`);
    }
    await new Promise((resolve) => setTimeout(resolve, waitMs));
  }
}

/** Runs a GraphQL query and returns its data. */
export async function queryGitHub<T>(
  client: GitHubClient,
  query: string,
  variables: Record<string, unknown>
): Promise<T> {
  const url = client.graphqlUrl ?? DEFAULT_GRAPHQL_URL;
  const response = await requestGitHub(client, url, { method: 'POST', body: { query, variables } });
  const { data, errors = [] } = (await response.json()) as {
    data?: T;
    errors?: Array<{ message: string; type?: string }>;
  };
  if (errors.length > 0) {
    // GitHub says the same about what does not exist and about what the token cannot read
    const hint = errors.some((e) => e.type === 'NOT_FOUND') ? ' (it does not exist, or the token cannot read it)' : '';
    throw new Error(`GitHub returned errors: ${errors.map((e) => e.message).join('; ')}${hint}`);
  }
  if (!data) throw new Error('GitHub returned an empty answer');
  return data;
}

export interface Connection<T> {
  pageInfo: { hasNextPage: boolean; endCursor: string | null };
  nodes: Array<T | null> | null;
}

/** Collects every page of a GraphQL connection. `readPage` returns null when there is nothing to read. */
export async function readAllPages<T>(
  readPage: (after: string | null) => Promise<Connection<T> | null>
): Promise<T[]> {
  const items: T[] = [];
  const seen = new Set<string>();
  let after: string | null = null;
  for (;;) {
    const page: Connection<T> | null = await readPage(after);
    for (const node of page?.nodes ?? []) if (node) items.push(node);
    if (!page?.pageInfo.hasNextPage) return items;
    after = page.pageInfo.endCursor;
    if (!after || seen.has(after)) throw new Error('GitHub pagination did not advance');
    seen.add(after);
  }
}

/** Milliseconds to wait when GitHub is limiting the rate, or undefined when it is not. */
function rateLimitWait(response: Response): number | undefined {
  if (response.status !== 403 && response.status !== 429) return undefined;
  const retryAfter = response.headers.get('retry-after');
  if (retryAfter) return Number(retryAfter) * 1000;
  if (response.headers.get('x-ratelimit-remaining') === '0') {
    return Math.max(0, Number(response.headers.get('x-ratelimit-reset')) * 1000 - Date.now());
  }
  return response.status === 429 ? 1000 : undefined;
}

function describeNetworkError(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  if (err.name === 'TimeoutError') return `no answer in ${REQUEST_TIMEOUT_MS / 1000} s`;
  const { code, message, cause } = (err.cause ?? {}) as { code?: string; message?: string; cause?: Error };
  // What a proxy answered is in the cause of the cause
  return [err.message, code ?? message, cause?.message].filter(Boolean).join(': ');
}
