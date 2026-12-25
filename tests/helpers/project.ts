import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { checkAgainstMergeQueue, type CheckMergeQueueOptions, type MergeQueueCheckReport } from '../../src/merge-queue.js';
import { runTriage, type RunTriageOptions } from '../../src/triage.js';
import type { BaseBranchReport, PairStatus, PRDiagnostics, TriageReport } from '../../src/types.js';
import { fakeGitHub, type FakePullRequest, type FakeQueue } from './fake-github.js';

/** What a commit does to the files: new content, or null to delete. Renames also work with directories. */
export interface Changes {
  files?: Record<string, string | Buffer | null>;
  rename?: Record<string, string>;
  /** Commit of each submodule. */
  submodules?: Record<string, string>;
}

interface CommitOptions extends Changes {
  /** Parent commits (default: the tip of `ref`). The files start from the first one. */
  parents?: string[];
}

interface PullRequestOptions extends CommitOptions, Partial<Omit<FakePullRequest, 'number' | 'headSha'>> {}

/**
 * A repository on a fake GitHub, for one test: the origin with its pull requests, and the clone of a user.
 * Commits are written straight into the origin, so the clone only has what a real one would have.
 */
export class Project {
  public readonly owner = 'acme';
  public readonly repo = 'shop';
  public readonly dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pr-triage-test-')));
  public readonly origin = path.join(this.dir, 'origin.git');
  public readonly clone = path.join(this.dir, 'clone');
  public readonly pullRequests: FakePullRequest[] = [];
  public readonly queues: Record<string, FakeQueue> = {};
  /** Comments of each issue or pull request. */
  public readonly comments: Record<number, Array<{ id: number; body: string }>> = {};
  public readonly fetch = fakeGitHub(this);

  constructor(files: Changes['files']) {
    git(this.dir, 'init', '-q', '--bare', '--initial-branch=main', this.origin);
    this.commit('main', { files, parents: [] });
    git(this.dir, 'clone', '-q', this.origin, this.clone);
  }

  /** Adds a commit to a branch of the origin and returns its SHA. */
  public commit(branch: string, changes: CommitOptions): string {
    return this.commitTo(`refs/heads/${branch}`, changes);
  }

  /** Opens a pull request with one commit on top of `parents` (default: the tip of its base branch). */
  public openPr(number: number, { files, rename, submodules, parents, ...pr }: PullRequestOptions): string {
    const baseRefName = pr.baseRefName ?? 'main';
    const headRefName = pr.headRefName ?? `branch-${number}`;
    const changes = { files, rename, submodules, parents: parents ?? [this.sha(baseRefName)] };
    const headSha = this.commitTo(`refs/pull/${number}/head`, changes);
    if (!pr.isFromFork) git(this.origin, 'update-ref', `refs/heads/${headRefName}`, headSha);
    this.pullRequests.push({ ...pr, number, headSha, headRefName, baseRefName });
    return headSha;
  }

  public sha(rev: string): string {
    return git(this.origin, 'rev-parse', '--verify', `${rev}^{commit}`);
  }

  public analyze(options: Partial<RunTriageOptions> = {}): Promise<TriageReport> {
    return runTriage({ ...this.defaults(), ...options });
  }

  /** The report of `main`, which is the only base branch of most tests. */
  public async analyzeMain(options: Partial<RunTriageOptions> = {}): Promise<BaseBranchReport> {
    return (await this.analyze(options)).reportsByBase.main;
  }

  public checkQueue(prNumber: number, options: Partial<CheckMergeQueueOptions> = {}): Promise<MergeQueueCheckReport> {
    return checkAgainstMergeQueue({ ...this.defaults(), prNumber, ...options });
  }

  public [Symbol.dispose](): void {
    try {
      fs.rmSync(this.dir, { recursive: true, force: true });
    } catch {
      // Windows does not delete a directory that a process is still using
    }
  }

  private defaults() {
    const repository = { owner: this.owner, repo: this.repo };
    return { repository, token: 'token', repoDir: this.clone, fetch: this.fetch };
  }

  private commitTo(ref: string, { files = {}, rename = {}, submodules = {}, parents }: CommitOptions): string {
    const stream: Array<string | Buffer> = [
      `commit ${ref}\nmark :1\ncommitter Dev <dev@example.com> 1700000000 +0000\ndata ${ref.length}\n${ref}\n`,
    ];
    const [parent = parents ? undefined : `${ref}^0`, ...merged] = parents ?? [];
    if (parent) stream.push(`from ${parent}\n`);
    for (const other of merged) stream.push(`merge ${other}\n`);
    for (const [from, to] of Object.entries(rename)) stream.push(`R ${JSON.stringify(from)} ${JSON.stringify(to)}\n`);
    for (const [dir, sha] of Object.entries(submodules)) stream.push(`M 160000 ${sha} ${dir}\n`);
    for (const [file, content] of Object.entries(files)) {
      if (content === null) {
        stream.push(`D ${file}\n`);
      } else {
        const data = Buffer.from(content);
        stream.push(`M 100644 inline ${file}\ndata ${data.length}\n`, data, '\n');
      }
    }
    stream.push('get-mark :1\n');
    const input = Buffer.concat(stream.map((part) => Buffer.from(part)));
    return execFileSync('git', ['fast-import', '--quiet', '--force', '--date-format=raw'], { cwd: this.origin, input })
      .toString()
      .trim();
  }
}

export function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

export function diagnosticsOf(report: BaseBranchReport, prNumber: number): PRDiagnostics {
  return report.diagnostics.find((d) => d.prNumber === prNumber)!;
}

/** 'clean', 'conflict', 'error' or 'skipped', by pair: { '1-2': 'conflict' }. The pairs that were not compared are missing. */
export function pairResults(report: BaseBranchReport): Record<string, string> {
  const describe = (status: PairStatus) => (status.state === 'evaluated' ? status.evaluation.status : status.state);
  return Object.fromEntries(report.pairMatrix.map((pair) => [`${pair.prA}-${pair.prB}`, describe(pair.status)]));
}

export function trainsOf(report: BaseBranchReport): number[][] {
  return report.mergeTrains.map((train) => train.orderedPrNumbers);
}
