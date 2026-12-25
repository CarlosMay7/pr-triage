import type { GitExecResult, GitRunner } from '../core/git-runner.js';
import { parseRemoteUrl, type RepoSlug } from './repository.js';

/** Upper bound for one download, so that a connection that never answers cannot hang the run. */
const NETWORK_TIMEOUT_MS = 5 * 60_000;
/** Keeps command lines below the limit of Windows. */
const REFS_PER_COMMAND = 500;

/** The remote of the user's clone. It is only read from: no ref, tag or FETCH_HEAD is ever written. */
export class GitRemote {
  constructor(
    private readonly runner: GitRunner,
    public readonly name: string
  ) {
    if (!/^[^-\s][^\s]*$/.test(name)) throw new Error(`Invalid git remote name: "${name}"`);
  }

  /** The repository it points to, or null when that cannot be told from its URL. */
  public async repository(): Promise<(RepoSlug & { host: string }) | null> {
    const res = await this.runner.exec(['remote', 'get-url', this.name]);
    if (res.exitCode !== 0) throw new Error(`This clone has no remote called "${this.name}"`);
    return parseRemoteUrl(res.stdout);
  }

  /** Current commit of each branch. Branches that do not exist are missing from the result. */
  public async branchTips(branches: readonly string[]): Promise<Map<string, string>> {
    // `--heads` makes the server send only branches: a large repository has thousands of refs/pull/*
    const tips = await this.lsRemote(['--heads'], branches.map((branch) => `refs/heads/${branch}`));
    return new Map(branches.flatMap((branch) => {
      const sha = tips.get(`refs/heads/${branch}`);
      return sha ? [[branch, sha] as const] : [];
    }));
  }

  public async pullRequestHeads(prNumbers: readonly number[]): Promise<Map<number, string>> {
    const heads = await this.lsRemote([], prNumbers.map((n) => `refs/pull/${n}/head`));
    return new Map(prNumbers.flatMap((n) => {
      const sha = heads.get(`refs/pull/${n}/head`);
      return sha ? [[n, sha] as const] : [];
    }));
  }

  /** Downloads commits, with their history, into the sandbox. */
  public async fetch(shas: Iterable<string>): Promise<void> {
    const unique = [...new Set(shas)];
    if (unique.length === 0) return;
    const args = ['fetch', '--no-tags', '--no-write-fetch-head'];
    // Without --refmap= git would also update the refs/remotes/* that the user has configured, and they
    // would point to commits that only exist in the sandbox
    args.push('--refmap=', '--no-recurse-submodules', '--stdin', '--', this.name);
    const res = await this.runner.exec(args, { stdin: `${unique.join('\n')}\n`, timeout: NETWORK_TIMEOUT_MS });
    this.check(res, 'download the pull requests');
  }

  public async isShallow(): Promise<boolean> {
    return (await this.runner.exec(['rev-parse', '--is-shallow-repository'])).stdout.trim() === 'true';
  }

  /** Completes the history of a shallow CI checkout. This does change the clone: never do it unasked. */
  public async unshallow(): Promise<void> {
    const res = await this.runner.exec(['fetch', '--unshallow', '--filter=blob:none', '--', this.name], {
      inUserClone: true,
      timeout: NETWORK_TIMEOUT_MS,
    });
    this.check(res, 'complete the shallow clone');
  }

  private async lsRemote(flags: string[], refs: string[]): Promise<Map<string, string>> {
    const shaByRef = new Map<string, string>();
    for (let i = 0; i < refs.length; i += REFS_PER_COMMAND) {
      const batch = refs.slice(i, i + REFS_PER_COMMAND);
      const res = await this.runner.exec(['ls-remote', ...flags, '--', this.name, ...batch], {
        timeout: NETWORK_TIMEOUT_MS,
      });
      this.check(res, 'read the branches');
      for (const line of res.stdout.split('\n')) {
        const [sha, ref] = line.split('\t');
        if (sha && ref) shaByRef.set(ref, sha);
      }
    }
    return shaByRef;
  }

  private check(res: GitExecResult, action: string): void {
    if (res.exitCode !== 0) {
      throw new Error(`Could not ${action} from "${this.name}" (exit ${res.exitCode}): ${res.stderr.trim()}`);
    }
  }
}
