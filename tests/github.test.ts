import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { queryGitHub, readAllPages, requestGitHub } from '../src/github/api.js';
import { upsertComment } from '../src/github/comments.js';
import { fetchMergeQueue } from '../src/github/merge-queue.js';
import { fetchOpenPullRequests, fetchPullRequest } from '../src/github/pull-requests.js';
import { mayBeGitHub, parseRemoteUrl } from '../src/github/repository.js';
import { fakeGitHub, type FakePullRequest } from './helpers/fake-github.js';

describe('requests to GitHub', () => {
  beforeEach(() => void vi.useFakeTimers({ toFake: ['setTimeout'] }));
  afterEach(() => void vi.useRealTimers());

  /** Sends a request to a server that gives these answers, one after another, and returns what it received. */
  async function send(answers: Array<Response | Error>, options: { method: string; safeToRepeat?: boolean } = { method: 'GET' }) {
    const fetch = vi.fn<typeof globalThis.fetch>();
    for (const answer of answers) answer instanceof Error ? fetch.mockRejectedValueOnce(answer) : fetch.mockResolvedValueOnce(answer);
    const setTimeout = vi.spyOn(globalThis, 'setTimeout');
    const result = requestGitHub({ token: 's3cret', fetch }, 'https://api.github.com/x', options).then(
      (response) => response.status,
      (err: Error) => err.message
    );
    await vi.runAllTimersAsync();
    const waits = setTimeout.mock.calls.map(([, ms]) => ms);
    setTimeout.mockRestore();
    return { result: await result, attempts: fetch.mock.calls.length, waits };
  }

  const unavailable = () => new Response('try later', { status: 502, statusText: 'Bad Gateway' });
  const limited = (headers: Record<string, string>) => new Response('', { status: 403, headers });

  it('are repeated when the failure is temporary', async () => {
    const lost = new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } });
    expect(await send([unavailable(), lost, new Response('ok')])).toEqual({ result: 200, attempts: 3, waits: [1000, 2000] });
    expect(await send([unavailable(), unavailable(), lost])).toMatchObject({
      result: 'GitHub request failed (GET https://api.github.com/x): fetch failed: ECONNRESET',
      attempts: 3,
    });
  });

  it('are not repeated when that could do the change twice, or when it would not help', async () => {
    expect(await send([unavailable()], { method: 'POST', safeToRepeat: false })).toMatchObject({
      result: 'GitHub request failed (POST https://api.github.com/x): 502 Bad Gateway: try later',
      attempts: 1,
    });
    expect(await send([new Response('Bad credentials', { status: 401 })])).toMatchObject({ attempts: 1 });
  });

  it('wait for the rate limit, unless it is too long', async () => {
    expect(await send([limited({ 'retry-after': '7' }), new Response('ok')])).toEqual({ result: 200, attempts: 2, waits: [7000] });
    const inAnHour = { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': `${Math.floor(Date.now() / 1000) + 3600}` };
    expect(await send([limited(inAnHour)])).toMatchObject({ result: expect.stringContaining('403'), attempts: 1 });
  });

  it('do not show the token in the errors', async () => {
    const { result } = await send([new TypeError('"Bearer s3cret" is an invalid header value')], { method: 'POST', safeToRepeat: false });
    expect(result).toContain('"Bearer ***" is an invalid header value');
  });

  it('fail when GraphQL answers with errors', async () => {
    const answer = (body: object) => queryGitHub({ token: 't', fetch: async () => Response.json(body) }, 'query', {});
    await expect(answer({ data: {}, errors: [{ message: 'one' }, { message: 'two' }] })).rejects.toThrow('GitHub returned errors: one; two');
    await expect(answer({})).rejects.toThrow('GitHub returned an empty answer');
  });

  it('stop if the pagination does not advance', async () => {
    const page = { nodes: [1], pageInfo: { hasNextPage: true, endCursor: 'same' } };
    await expect(readAllPages(async () => page)).rejects.toThrow('pagination did not advance');
  });
});

describe('pull requests', () => {
  const pr = (number: number, other: Partial<FakePullRequest> = {}): FakePullRequest => ({
    number,
    headSha: `${number}`.repeat(40),
    headRefName: `branch-${number}`,
    baseRefName: 'main',
    ...other,
  });
  const repository = {
    owner: 'acme',
    repo: 'shop',
    comments: {},
    pullRequests: [
      pr(1),
      pr(2, { author: null, headRepo: null }),
      pr(3, { headRepo: 'someone/shop', isDraft: true }),
      pr(4, { baseRefName: 'next' }),
      pr(5, { baseRefName: 'old' }),
      pr(6, { state: 'CLOSED' }),
    ],
    queues: { main: { prs: [3, 1], mergeMethod: 'SQUASH' as const } },
  };
  const github = { ...repository, token: 't', fetch: fakeGitHub(repository) };
  const numbers = async (baseRefs?: string[]) => (await fetchOpenPullRequests(github, baseRefs)).map((p) => p.number);

  it('are read from all the pages, and filtered by base branch', async () => {
    expect(await numbers()).toEqual([1, 2, 3, 4, 5]);
    expect(await numbers(['next'])).toEqual([4]);
    expect(await numbers(['next', 'main'])).toEqual([1, 2, 3, 4]);
  });

  it('can come from deleted accounts and forks', async () => {
    expect((await fetchPullRequest(github, 2)).pr).toEqual({
      number: 2,
      title: 'PR 2',
      author: null,
      headRepo: 'ex-contributor/<deleted>',
      headRefName: 'branch-2',
      headSha: '2'.repeat(40),
      baseRefName: 'main',
      draft: false,
      updatedAt: '2026-01-01T00:00:00Z',
    });
  });

  it('are in the order of the merge queue', async () => {
    const queue = await fetchMergeQueue(github, 'main');
    expect(queue?.mergeMethod).toBe('squash');
    expect(queue?.entries.map((entry) => [entry.position, entry.pr.number, entry.pr.draft])).toEqual([[1, 3, true], [2, 1, false]]);
    expect(await fetchMergeQueue(github, 'next')).toBeNull();
  });

  it('give a clear error when the repository cannot be read', async () => {
    const other = { ...github, repo: 'typo' };
    await expect(fetchOpenPullRequests(other)).rejects.toThrow('"acme/typo" not found, or the token cannot read it');
    await expect(fetchMergeQueue(other, 'main')).rejects.toThrow('"acme/typo" not found');
  });
});

describe('the comment with the report', () => {
  it('is created once and then updated, without touching the ones that quote it', async () => {
    const quoted = { id: 1, body: '> <!-- marker -->\nWhat is this?' };
    const others = Array.from({ length: 120 }, (_, i) => ({ id: i + 2, body: 'hello' }));
    const comments = { 7: [quoted, ...others] };
    const repository = { owner: 'acme', repo: 'shop', pullRequests: [], queues: {}, comments };
    const github = { ...repository, token: 't', fetch: fakeGitHub(repository) };
    const post = (body: string) => upsertComment(github, { issue: 7, marker: '<!-- marker -->', body });

    expect(await post('first')).toBe('created');
    expect(await post('second')).toBe('updated'); // it is in the second page

    expect(comments[7]).toHaveLength(122);
    expect(comments[7].at(-1)!.body).toBe('<!-- marker -->\nsecond');
    expect(comments[7][0]).toEqual({ id: 1, body: '> <!-- marker -->\nWhat is this?' });
  });
});

describe('the URL of a remote', () => {
  it.each([
    ['https://github.com/acme/shop.git', 'github.com'],
    ['https://user:token@github.com/acme/shop/', 'github.com'],
    ['git@github.com:acme/shop.git', 'github.com'],
    ['ssh://git@ssh.github.com:443/acme/shop.git', 'ssh.github.com'],
    ['github-work:acme/shop', 'github-work'],
    ['https://git.example.com/acme/shop', 'git.example.com'],
  ])('%s', (url, host) => {
    expect(parseRemoteUrl(url)).toEqual({ host, owner: 'acme', repo: 'shop' });
  });

  it.each(['/srv/git/shop.git', '../shop.git', 'C:\\code\\shop', 'C:/code/shop', 'https://github.com/acme', 'https://gitlab.com/a/b/c', ''])(
    'is not a repository of GitHub: "%s"',
    (url) => expect(parseRemoteUrl(url)).toBeNull()
  );

  it('tells apart GitHub from other services', () => {
    expect(['github.com', 'ssh.github.com', 'github-work'].map(mayBeGitHub)).toEqual([true, true, true]);
    expect(['gitlab.com', 'git.example.com', 'github.com.evil.example'].map(mayBeGitHub)).toEqual([false, false, false]);
  });
});
