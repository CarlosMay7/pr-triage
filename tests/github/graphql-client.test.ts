import { describe, it, expect, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  DEFAULT_GITHUB_GRAPHQL_ENDPOINT,
  fetchOpenPullRequests,
} from '../../src/github/index.js';

function loadFixture(name: string): string {
  return fs.readFileSync(
    path.resolve(import.meta.dirname, 'fixtures', name),
    'utf8'
  );
}

function jsonResponse(body: unknown, status = 200, statusText = 'OK'): Response {
  return new Response(typeof body === 'string' ? body : JSON.stringify(body), {
    status,
    statusText,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('fetchOpenPullRequests', () => {
  it('paginates through GraphQL responses and maps PullRequestRef including ghost authors and deleted forks', async () => {
    const page1 = loadFixture('prs-page1.json');
    const page2 = loadFixture('prs-page2.json');

    const mockFetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(jsonResponse(page1))
      .mockResolvedValueOnce(jsonResponse(page2));

    const prs = await fetchOpenPullRequests({
      owner: 'org',
      repo: 'repo',
      token: 'ghp_test_token',
      fetch: mockFetch,
    });

    expect(mockFetch).toHaveBeenCalledTimes(2);

    const [url1, init1] = mockFetch.mock.calls[0];
    expect(url1).toBe(DEFAULT_GITHUB_GRAPHQL_ENDPOINT);
    expect(init1?.method).toBe('POST');
    expect((init1?.headers as Record<string, string>).Authorization).toBe('Bearer ghp_test_token');
    const body1 = JSON.parse(init1?.body as string);
    expect(body1.variables).toEqual({
      owner: 'org',
      repo: 'repo',
      first: 100,
      after: null,
      baseRefName: null,
    });

    const body2 = JSON.parse(mockFetch.mock.calls[1][1]?.body as string);
    expect(body2.variables.after).toBe('cursor-page-1');

    expect(prs).toEqual([
      {
        number: 10,
        title: 'feat: add parser fast-path',
        author: 'alice',
        headRepo: 'org/repo',
        headRefName: 'feat/parser-fast-path',
        headSha: '1111111111111111111111111111111111111111',
        baseRefName: 'main',
        baseSha: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        draft: false,
        updatedAt: '2026-12-01T10:00:00Z',
        lastCiCommitSha: '1111111111111111111111111111111111111111',
      },
      {
        number: 11,
        title: 'fix: handle deleted contributor',
        author: null,
        headRepo: 'contributor/repo',
        headRefName: 'patch-1',
        headSha: '2222222222222222222222222222222222222222',
        baseRefName: 'main',
        baseSha: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        draft: true,
        updatedAt: '2026-12-01T09:00:00Z',
      },
      {
        number: 12,
        title: 'chore: update release notes',
        author: 'bob',
        headRepo: 'bob/<deleted>',
        headRefName: 'release-notes',
        headSha: '3333333333333333333333333333333333333333',
        baseRefName: 'develop',
        baseSha: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
        draft: false,
        updatedAt: '2026-12-01T08:00:00Z',
        lastCiCommitSha: '3333333333333333333333333333333333333333',
      },
      {
        number: 13,
        title: 'docs: fix typo',
        author: null,
        headRepo: 'unknown/<deleted>',
        headRefName: 'fix-typo',
        headSha: '4444444444444444444444444444444444444444',
        baseRefName: 'release/v1',
        baseSha: 'cccccccccccccccccccccccccccccccccccccccc',
        draft: false,
        updatedAt: '2026-12-01T07:00:00Z',
      },
    ]);
  });

  it('passes single baseRefName to GraphQL query variables', async () => {
    const page1 = JSON.parse(loadFixture('prs-page1.json'));
    page1.data.repository.pullRequests.pageInfo.hasNextPage = false;

    const mockFetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(jsonResponse(page1));

    const prs = await fetchOpenPullRequests({
      owner: 'org',
      repo: 'repo',
      token: 'ghp_test_token',
      baseRefs: ['main'],
      fetch: mockFetch,
    });

    const body = JSON.parse(mockFetch.mock.calls[0][1]?.body as string);
    expect(body.variables.baseRefName).toBe('main');
    expect(prs.map((p) => p.number)).toEqual([10, 11]);
  });

  it('filters client-side when multiple baseRefs are provided', async () => {
    const mockFetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(jsonResponse(loadFixture('prs-page1.json')))
      .mockResolvedValueOnce(jsonResponse(loadFixture('prs-page2.json')));

    const prs = await fetchOpenPullRequests({
      owner: 'org',
      repo: 'repo',
      token: 'ghp_test_token',
      baseRefs: ['main', 'develop'],
      fetch: mockFetch,
    });

    const body = JSON.parse(mockFetch.mock.calls[0][1]?.body as string);
    expect(body.variables.baseRefName).toBeNull();
    expect(prs.map((p) => p.number)).toEqual([10, 11, 12]);
  });

  it('tolerates scoped FORBIDDEN error on statusCheckRollup when minimal token permissions are used', async () => {
    const page1 = JSON.parse(loadFixture('prs-page1.json'));
    page1.data.repository.pullRequests.pageInfo.hasNextPage = false;
    page1.data.repository.pullRequests.nodes[0].commits.nodes[0].commit.statusCheckRollup = null;
    page1.errors = [
      {
        type: 'FORBIDDEN',
        path: ['repository', 'pullRequests', 'nodes', 0, 'commits', 'nodes', 0, 'commit', 'statusCheckRollup'],
        message: 'Resource not accessible by integration',
      },
    ];

    const mockFetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(jsonResponse(page1));

    const prs = await fetchOpenPullRequests({
      owner: 'org',
      repo: 'repo',
      token: 'ghp_minimal',
      fetch: mockFetch,
    });

    expect(prs).toHaveLength(2);
    expect(prs[0].lastCiCommitSha).toBeUndefined();
  });

  it('throws on HTTP error responses', async () => {
    const mockFetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(jsonResponse('Bad credentials', 401, 'Unauthorized'));

    await expect(
      fetchOpenPullRequests({
        owner: 'org',
        repo: 'repo',
        token: 'ghp_secret_value',
        fetch: mockFetch,
      })
    ).rejects.toThrow(/401 Unauthorized/);
  });

  it('throws on fatal GraphQL errors and missing repository', async () => {
    const mockFetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(
        jsonResponse({
          data: { repository: null },
          errors: [{ message: 'Could not resolve to a Repository' }],
        })
      );

    await expect(
      fetchOpenPullRequests({
        owner: 'org',
        repo: 'missing',
        token: 'ghp_test_token',
        fetch: mockFetch,
      })
    ).rejects.toThrow(/Could not resolve to a Repository/);
  });

  it('throws if hasNextPage is true but endCursor does not advance', async () => {
    const page1 = JSON.parse(loadFixture('prs-page1.json'));
    page1.data.repository.pullRequests.pageInfo.endCursor = null;

    const mockFetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(jsonResponse(page1));

    await expect(
      fetchOpenPullRequests({
        owner: 'org',
        repo: 'repo',
        token: 'ghp_test_token',
        fetch: mockFetch,
      })
    ).rejects.toThrow(/endCursor/);
  });

  it('validates required inputs and pageSize bounds', async () => {
    const mockFetch = vi.fn<typeof globalThis.fetch>();

    await expect(
      fetchOpenPullRequests({ owner: '', repo: 'repo', token: 't', fetch: mockFetch })
    ).rejects.toThrow(/owner/);
    await expect(
      fetchOpenPullRequests({ owner: 'o', repo: '', token: 't', fetch: mockFetch })
    ).rejects.toThrow(/repo/);
    await expect(
      fetchOpenPullRequests({ owner: 'o', repo: 'r', token: '  ', fetch: mockFetch })
    ).rejects.toThrow(/token/);
    await expect(
      fetchOpenPullRequests({ owner: 'o', repo: 'r', token: 't', pageSize: 101, fetch: mockFetch })
    ).rejects.toThrow(/pageSize/);

    expect(mockFetch).not.toHaveBeenCalled();
  });
});
