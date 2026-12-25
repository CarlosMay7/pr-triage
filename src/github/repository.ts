export interface RepoSlug {
  owner: string;
  repo: string;
}

const NAME = /^(?!\.{1,2}$)[A-Za-z0-9._-]+$/;

/** Parses 'owner/repo'. Returns null when it is anything else. */
export function parseRepoSlug(value: string): RepoSlug | null {
  const [owner, repo, ...rest] = value.trim().split('/');
  if (!owner || !repo || rest.length > 0 || !NAME.test(owner) || !NAME.test(repo)) return null;
  return { owner, repo };
}

/** Parses an HTTPS, SSH or scp-like (`git@host:owner/repo.git`) remote. Returns null for local paths. */
export function parseRemoteUrl(remoteUrl: string): (RepoSlug & { host: string }) | null {
  const value = remoteUrl.trim();
  const match =
    /^(?:https?|ssh|git):\/\/(?:[^/@]+@)?([^/:@]+)(?::\d+)?\/(.+)$/i.exec(value) ??
    // Two characters or more: `C:/repo` is a Windows path
    /^(?:[^/@\s]+@)?([^/:@\s\\]{2,}):([^/\\\s]\S*)$/.exec(value);
  const slug = match && parseRepoSlug(match[2].replace(/\/+$/, '').replace(/\.git$/i, ''));
  return slug && { ...slug, host: match[1].toLowerCase() };
}

/** Hides the user and password of the URLs of a text. */
export function hidePassword(text: string): string {
  return text.replace(/\/\/[^/@\s]+@/g, '//***@');
}

/** False for the full host name of another service. `github-work` and `github.com-work` are aliases of ~/.ssh/config. */
export function mayBeGitHub(host: string): boolean {
  return !host.includes('.') || /(^|\.)github\.com(-.+)?$/.test(host);
}
