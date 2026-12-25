import { Budget, GitTimeoutError } from './budget.js';
import type { GitExecutionMode, GitRunner } from './git-runner.js';

/**
 * What to hand to `git merge-tree` for a projected tree: the tree itself on Git >= 2.45,
 * or a synthetic commit on top of the base on Git 2.40-2.44.
 */
export class MergeRefs {
  public readonly base: string;
  private readonly native: boolean;
  private readonly commitByTree = new Map<string, string>();

  constructor(
    private readonly runner: GitRunner,
    private readonly budget: Budget,
    private readonly opts: {
      mode: GitExecutionMode;
      baseSha: string;
      baseTreeOid: string;
      oidLabels?: Map<string, string>;
    }
  ) {
    this.native = opts.mode === 'native-trees-2.45+';
    this.base = this.native ? opts.baseTreeOid : opts.baseSha;
  }

  public async for(treeOid: string): Promise<string> {
    if (this.native) return treeOid;
    const existing = this.commitByTree.get(treeOid);
    if (existing) return existing;
    if (this.budget.exceeded()) throw new GitTimeoutError('time budget exceeded');
    const sha = await this.runner.commitTree(treeOid, [this.opts.baseSha], 'triage-proj', this.budget.remaining());
    this.commitByTree.set(treeOid, sha);
    const label = this.opts.oidLabels?.get(treeOid);
    if (label) this.opts.oidLabels!.set(sha, label);
    return sha;
  }
}
