import { spawn } from 'node:child_process';
import { clampTimer, GitTimeoutError } from './budget.js';
import type { GitSandbox } from './git-sandbox.js';

const OID_REGEX = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i;

/**
 * Fixed identity and date, so that the same merge always gets the same commit. The date is in the future because
 * Git looks for the merge base from the newest commit to the oldest: with an old one it would visit all the history.
 */
const SYNTHETIC_COMMIT_ENV: NodeJS.ProcessEnv = {
  GIT_AUTHOR_NAME: 'pr-triage',
  GIT_AUTHOR_EMAIL: 'pr-triage@local',
  GIT_AUTHOR_DATE: '2099-01-01T00:00:00Z',
  GIT_COMMITTER_NAME: 'pr-triage',
  GIT_COMMITTER_EMAIL: 'pr-triage@local',
  GIT_COMMITTER_DATE: '2099-01-01T00:00:00Z',
};

export interface GitExecResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export interface GitExecOptions {
  timeout?: number;
  /** Writes to the user's clone instead of the sandbox. Only to complete a shallow clone. */
  inUserClone?: boolean;
  stdin?: string;
  env?: NodeJS.ProcessEnv;
}

export function assertOid(oid: string, what: string): void {
  if (!OID_REGEX.test(oid)) throw new Error(`Invalid ${what}: "${oid}"`);
}

export class GitRunner {
  constructor(private readonly sandbox: GitSandbox) {}

  /** Returns `git --version` and rejects versions without a usable `merge-tree --stdin`. */
  public async getVersion(): Promise<string> {
    const version = (await this.read(['--version'])).trim();
    const match = /git\s+version\s+(\d+)\.(\d+)/i.exec(version);
    if (!match) {
      throw new Error(`Unable to parse git version from: "${version}"`);
    }
    const [major, minor] = [Number(match[1]), Number(match[2])];
    if (major < 2 || (major === 2 && minor < 39)) {
      throw new Error(`Git ${major}.${minor} is not supported: pr-triage needs Git 2.39 or later`);
    }
    return version;
  }

  /** The output of a command that has to work. */
  public async read(args: string[], options?: GitExecOptions): Promise<string> {
    const res = await this.exec(args, options);
    if (res.exitCode !== 0) throw new Error(`git ${args[0]} failed (exit ${res.exitCode}): ${res.stderr.trim()}`);
    return res.stdout;
  }

  public exec(args: string[], options: GitExecOptions = {}): Promise<GitExecResult> {
    const { timeout, inUserClone = false, stdin = '' } = options;

    return new Promise((resolve, reject) => {
      const child = spawn('git', args, {
        cwd: this.sandbox.repoDir,
        env: { ...(inUserClone ? process.env : this.sandbox.getEnv()), ...options.env },
        // Stopping git while it writes to the clone would leave its lock files there
        signal: inUserClone ? undefined : this.sandbox.signal,
        killSignal: 'SIGKILL',
      });
      const stdout: Buffer[] = [];
      const stderr: Buffer[] = [];

      const timer =
        timeout === undefined
          ? undefined
          : setTimeout(() => {
              child.kill('SIGKILL');
              // A helper started by git (ssh, a credential prompt) may still hold the pipes open
              child.stdout.destroy();
              child.stderr.destroy();
              reject(new GitTimeoutError(`git ${args[0]} timed out after ${Math.round(timeout)} ms`));
            }, clampTimer(timeout));

      child.stdout.on('data', (chunk: Buffer) => stdout.push(chunk));
      child.stderr.on('data', (chunk: Buffer) => stderr.push(chunk));
      child.on('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
      child.on('close', (code, signal) => {
        clearTimeout(timer);
        const errText = Buffer.concat(stderr).toString('utf8');
        resolve({
          stdout: Buffer.concat(stdout).toString('utf8'),
          stderr: signal ? `${errText}\ngit was killed by ${signal}`.trim() : errText,
          // `code` is null when a signal ended the process (for example, out of memory)
          exitCode: code ?? 128,
        });
      });

      child.stdin.on('error', () => {
        // git exited before reading its input: 'close' reports why
      });
      child.stdin.end(stdin);
    });
  }

  /** Creates a commit in the sandbox without touching refs or the user's configuration. */
  public async commitTree(
    treeOid: string,
    parents: string[],
    message: string,
    timeout?: number
  ): Promise<string> {
    assertOid(treeOid, 'tree OID');
    for (const parent of parents) assertOid(parent, 'parent OID');

    const args = ['commit-tree', '--no-gpg-sign', treeOid, ...parents.flatMap((p) => ['-p', p]), '-m', message];
    return (await this.read(args, { env: SYNTHETIC_COMMIT_ENV, timeout })).trim();
  }
}
