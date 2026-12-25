import { requestGitHub, type GitHubRepository } from './api.js';

export const DEFAULT_API_URL = 'https://api.github.com';
/** Limit of GitHub for the text of a comment. */
export const COMMENT_MAX_LENGTH = 65_536;

interface IssueComment {
  id: number;
  body?: string | null;
}

/**
 * Creates the comment that starts with `marker`, or updates it if it is already there. Comments that only
 * quote the marker belong to someone else and are left alone.
 */
export async function upsertComment(
  github: GitHubRepository,
  { issue, marker, body, apiUrl = DEFAULT_API_URL }: { issue: number; marker: string; body: string; apiUrl?: string }
): Promise<'created' | 'updated'> {
  const issuesUrl = `${apiUrl.replace(/\/+$/, '')}/repos/${github.owner}/${github.repo}/issues`;
  const content = { body: `${marker}\n${body}` };

  for (let page = 1; ; page++) {
    const url = `${issuesUrl}/${issue}/comments?per_page=100&page=${page}`;
    const comments = (await (await requestGitHub(github, url, { method: 'GET' })).json()) as IssueComment[];
    const existing = comments.find((comment) => comment.body?.startsWith(marker));
    if (existing) {
      await requestGitHub(github, `${issuesUrl}/comments/${existing.id}`, { method: 'PATCH', body: content });
      return 'updated';
    }
    if (comments.length < 100) break;
  }
  await requestGitHub(github, `${issuesUrl}/${issue}/comments`, { method: 'POST', body: content, safeToRepeat: false });
  return 'created';
}
