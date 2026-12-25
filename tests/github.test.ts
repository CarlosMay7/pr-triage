import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { queryGitHub, readAllPages, requestGitHub } from '../src/github/api.js';
import { upsertComment } from '../src/github/comments.js';
import { fetchMergeQueue } from '../src/github/merge-queue.js';
import { fetchOpenPullRequests, fetchPullRequest } from '../src/github/pull-requests.js';
import { hidePassword, mayBeGitHub, parseRemoteUrl } from '../src/github/repository.js';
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

  it('say why a proxy rejects them', async () => {
    const cause = Object.assign(new Error('Request was cancelled.', { cause: new Error('Proxy response (407)') }), { code: 0 });
    const { result } = await send([new TypeError('fetch failed', { cause })], { method: 'POST', safeToRepeat: false });
    expect(result).toContain('fetch failed: Proxy response (407)');
  });

  it('have a time limit', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response('ok'));
    await requestGitHub({ token: 't', fetch }, 'https://api.github.com/x', { method: 'GET' });
    expect(fetch.mock.calls[0][1]?.signal).toBeInstanceOf(AbortSignal);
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
      pr(2, { author: null, isFromFork: true }),
      pr(3, { isDraft: true, updatedAt: '2026-01-02T00:00:00Z' }),
      pr(4, { baseRefName: 'next' }),
      pr(5, { baseRefName: 'old' }),
      pr(6, { state: 'CLOSED' }),
    ],
    queues: { main: { prs: [3, 1], mergeMethod: 'SQUASH' as const } },
  };
  const github = { ...repository, token: 't', fetch: fakeGitHub(repository) };

  it('are read from all the pages, and the last ones to be updated go first', async () => {
    const pullRequests = await fetchOpenPullRequests(github);
    expect(pullRequests.map((pr) => pr.prNumber)).toEqual([3, 1, 2, 4, 5]);
  });

  it('can come from forks and deleted accounts', async () => {
    expect((await fetchPullRequest(github, 2)).pr).toEqual({
      prNumber: 2,
      title: 'PR 2',
      author: null,
      headRefName: 'branch-2',
      headSha: '2'.repeat(40),
      baseRefName: 'main',
      isDraft: false,
      isFromFork: true,
    });
  });

  it('are in the order of the merge queue', async () => {
    const queue = await fetchMergeQueue(github, 'main');
    expect(queue?.mergeMethod).toBe('squash');
    expect(queue?.entries.map((entry) => [entry.position, entry.pr.prNumber, entry.pr.isDraft])).toEqual([[1, 3, true], [2, 1, false]]);
    expect(await fetchMergeQueue(github, 'next')).toBeNull();
  });

  it('are never taken from an incomplete queue, which would give a green light', async () => {
    const answer = (mergeQueue: object) => ({ ...github, fetch: async () => Response.json({ data: { repository: { mergeQueue } } }) });
    const entries = { nodes: [{ position: 1, state: 'QUEUED', pullRequest: null }], pageInfo: { hasNextPage: false } };
    await expect(fetchMergeQueue(answer({ entries }), 'main')).rejects.toThrow('which PR is in position 1');
    await expect(fetchMergeQueue(answer({ entries: null }), 'main')).rejects.toThrow('what is in the merge queue of "main"');
  });

  it('give a clear error when they cannot be read', async () => {
    const hint = ' (it does not exist, or the token cannot read it)';
    await expect(fetchOpenPullRequests({ ...github, repo: 'typo' })).rejects.toThrow(
      `Could not resolve to a Repository with the name 'acme/typo'.${hint}`
    );
    await expect(fetchPullRequest(github, 99)).rejects.toThrow(`Could not resolve to a PullRequest with the number of 99.${hint}`);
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

  it('is not created twice when the answer is lost', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async (_url, init) =>
      init?.method === 'POST' ? new Response('', { status: 502 }) : Response.json([])
    );
    const github = { owner: 'acme', repo: 'shop', token: 't', fetch };
    await expect(upsertComment(github, { issue: 7, marker: '<!-- marker -->', body: 'x' })).rejects.toThrow('502');
    expect(fetch).toHaveBeenCalledTimes(2);
  });
});

describe('the URL of a remote', () => {
  it.each([
    ['https://github.com/acme/shop.git', 'github.com'],
    ['https://user:token@github.com/acme/shop/', 'github.com'],
    ['git@github.com:acme/shop.git', 'github.com'],
    ['ssh://git@ssh.github.com:443/acme/shop.git', 'ssh.github.com'],
    ['github-work:acme/shop', 'github-work'],
    ['git@github.com-work:acme/shop.git', 'github.com-work'],
    ['https://git.example.com/acme/shop', 'git.example.com'],
  ])('%s', (url, host) => {
    expect(parseRemoteUrl(url)).toEqual({ host, owner: 'acme', repo: 'shop' });
  });

  it.each(['/srv/git/shop.git', '../shop.git', 'C:\\code\\shop', 'C:/code/shop', 'https://github.com/acme', 'https://gitlab.com/a/b/c', ''])(
    'is not a repository of GitHub: "%s"',
    (url) => expect(parseRemoteUrl(url)).toBeNull()
  );

  it('can be shown without its password', () => {
    expect(hidePassword('from https://user:s3cret@github.com/a/b and https://x@h/c')).toBe('from https://***@github.com/a/b and https://***@h/c');
  });

  it('tells apart GitHub from other services', () => {
    const [yes, no] = [['github.com', 'ssh.github.com', 'github-work', 'github.com-work'], ['gitlab.com', 'git.example.com', 'github.com.evil.example', 'mygithub.com']];
    expect(yes.filter((host) => !mayBeGitHub(host))).toEqual([]);
    expect(no.filter(mayBeGitHub)).toEqual([]);
  });
});
