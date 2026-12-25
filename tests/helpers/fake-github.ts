import { schema as githubSchema } from '@octokit/graphql-schema';
import { buildSchema, graphql, type GraphQLSchema } from 'graphql';

export interface FakePullRequest {
  number: number;
  headSha: string;
  title?: string;
  /** Null for a deleted account. */
  author?: string | null;
  headRefName: string;
  baseRefName: string;
  /** 'owner/repo' of a fork, or null when the fork was deleted. */
  headRepo?: string | null;
  isDraft?: boolean;
  state?: 'OPEN' | 'CLOSED' | 'MERGED';
}

export interface FakeQueue {
  /** In queue order. */
  prs: number[];
  mergeMethod?: 'MERGE' | 'SQUASH' | 'REBASE';
}

interface FakeRepository {
  owner: string;
  repo: string;
  pullRequests: FakePullRequest[];
  queues: Record<string, FakeQueue>;
  comments: Record<number, Array<{ id: number; body: string }>>;
}

const PAGE_SIZE = 3; // smaller than what the tool asks for, so that every test goes through the pagination

let schema: GraphQLSchema | undefined;

/**
 * GitHub's API in memory. The queries run against GitHub's official schema: one that asks for a field that does
 * not exist fails, and the answer only has the fields that were asked for.
 */
export function fakeGitHub(repository: FakeRepository): typeof globalThis.fetch {
  return async (input, init) => {
    const url = new URL(String(input));
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    if (url.pathname.endsWith('/graphql')) {
      schema ??= buildSchema(githubSchema.idl, { assumeValid: true });
      const rootValue = resolvers(repository);
      return Response.json(await graphql({ schema, source: body.query, variableValues: body.variables, rootValue }));
    }
    return answerRest(repository, init?.method ?? 'GET', url, body);
  };
}

function resolvers({ owner, repo, pullRequests, queues }: FakeRepository) {
  const toNode = (pr: FakePullRequest) => {
    const headRepo = pr.headRepo === undefined ? `${owner}/${repo}` : pr.headRepo;
    return {
      number: pr.number,
      title: pr.title ?? `PR ${pr.number}`,
      author: pr.author === null ? null : { __typename: 'User', login: pr.author ?? 'dev' },
      headRepository: headRepo && { nameWithOwner: headRepo },
      headRepositoryOwner: { __typename: 'User', login: headRepo?.split('/')[0] ?? 'ex-contributor' },
      headRefName: pr.headRefName,
      headRefOid: pr.headSha,
      baseRefName: pr.baseRefName,
      isDraft: pr.isDraft ?? false,
      state: pr.state ?? 'OPEN',
      updatedAt: '2026-01-01T00:00:00Z',
    };
  };
  const connection = <T>(all: T[], { after }: { after?: string }) => {
    const start = Number(after ?? 0);
    const end = start + PAGE_SIZE;
    return { nodes: all.slice(start, end), pageInfo: { hasNextPage: end < all.length, endCursor: `${end}` } };
  };

  return {
    repository: (args: { owner: string; name: string }) => {
      if (args.owner !== owner || args.name !== repo) return null;
      return {
        pullRequests: (query: { baseRefName?: string; after?: string }) => {
          const open = pullRequests.filter((pr) => (pr.state ?? 'OPEN') === 'OPEN');
          return connection(open.filter((pr) => !query.baseRefName || pr.baseRefName === query.baseRefName).map(toNode), query);
        },
        pullRequest: ({ number }: { number: number }) => {
          const pr = pullRequests.find((candidate) => candidate.number === number);
          return pr ? toNode(pr) : null;
        },
        mergeQueue: ({ branch }: { branch: string }) => {
          const queue = queues[branch];
          if (!queue) return null;
          const entries = queue.prs.map((n, i) => ({
            position: i + 1,
            state: 'QUEUED',
            pullRequest: toNode(pullRequests.find((pr) => pr.number === n)!),
          }));
          entries.reverse(); // GitHub does not promise any order: the tool has to sort them
          return {
            configuration: { mergeMethod: queue.mergeMethod ?? 'MERGE' },
            entries: (args: { after?: string }) => connection(entries, args),
          };
        },
      };
    },
  };
}

function answerRest(repository: FakeRepository, method: string, url: URL, body: { body: string }): Response {
  const { owner, repo, comments } = repository;
  const [, issue, id] = new RegExp(`/repos/${owner}/${repo}/issues/(?:(\\d+)/comments|comments/(\\d+))$`).exec(url.pathname) ?? [];
  if (method === 'PATCH' && id) {
    const comment = Object.values(comments).flat().find((c) => c.id === Number(id))!;
    comment.body = body.body;
    return Response.json(comment);
  }
  if (!issue) return new Response('Not Found', { status: 404 });

  const list = (comments[Number(issue)] ??= []);
  if (method === 'POST') {
    list.push({ id: 1000 * Number(issue) + list.length, body: body.body });
    return Response.json({}, { status: 201 });
  }
  const start = (Number(url.searchParams.get('page')) - 1) * 100;
  return Response.json(list.slice(start, start + 100));
}
