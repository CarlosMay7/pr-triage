import type { PRDiagnostics, PullRequestRef } from '../types.js';
import type { Budget } from './budget.js';
import { mapWithConcurrency } from './concurrency.js';
import type { GitRunner } from './git-runner.js';

const MAX_COMMITS_FOR_ANCESTRY_SET = 5000;

export interface RelationshipInput {
  prs: PullRequestRef[];
  diagnostics: Map<number, PRDiagnostics>;
  cleanTrees: Map<number, string>;
  /** PRs whose ahead/behind counts are trustworthy. */
  counted: Set<number>;
  baseSha: string;
  baseTreeOid: string;
  upstreamRepo: string;
  concurrency: number;
}

/** Fills stackedOnPR, identicalTreePRs and includesCommitsOfPRs (RFC §5.1 precedence). */
export async function linkRelatedPrs(runner: GitRunner, budget: Budget, input: RelationshipInput): Promise<void> {
  const { prs, diagnostics, cleanTrees, baseTreeOid, upstreamRepo } = input;
  for (const pr of prs) {
    const diag = diagnostics.get(pr.number)!;
    const parent = prs.find(
      (o) => o.number !== pr.number && pr.baseRefName === o.headRefName && o.headRepo === upstreamRepo
    );
    if (parent) diag.stackedOnPR = parent.number;

    const tree = cleanTrees.get(pr.number);
    if (tree && tree !== baseTreeOid) {
      diag.identicalTreePRs = prs
        .filter((o) => o.number !== pr.number && cleanTrees.get(o.number) === tree)
        .map((o) => o.number);
    }
  }

  const cleanByBase = new Map<string, PullRequestRef[]>();
  for (const pr of prs) {
    if (!cleanTrees.has(pr.number)) continue;
    cleanByBase.set(pr.baseRefName, [...(cleanByBase.get(pr.baseRefName) ?? []), pr]);
  }
  for (const group of cleanByBase.values()) {
    await linkAncestry(runner, budget, input, group);
  }
}

/**
 * Ancestry inside one base branch. `rev-list base..head` is read at most once per PR, so checking a pair is an
 * in-memory lookup; `merge-base --is-ancestor` is only the fallback for PRs without a usable commit set.
 */
async function linkAncestry(
  runner: GitRunner,
  budget: Budget,
  { diagnostics, counted, baseSha, concurrency }: RelationshipInput,
  group: PullRequestRef[]
): Promise<void> {
  const ahead = (pr: PullRequestRef) => diagnostics.get(pr.number)!.commitsAheadOfBase;
  const minAhead = Math.min(...group.filter((pr) => counted.has(pr.number) && ahead(pr) > 0).map(ahead));

  const commitSets = new Map<number, Set<string>>();
  const needSet = group.filter(
    (pr) => counted.has(pr.number) && ahead(pr) > minAhead && ahead(pr) <= MAX_COMMITS_FOR_ANCESTRY_SET
  );
  await mapWithConcurrency(needSet, concurrency, async (pr) => {
    const res = await budget.run((timeout) => runner.exec(['rev-list', `${baseSha}..${pr.headSha}`], { timeout }));
    if (res?.exitCode === 0) commitSets.set(pr.number, new Set(res.stdout.split(/\r?\n/).filter(Boolean)));
  });

  /** true / false when it can be decided in memory, undefined when git has to be asked. */
  const includes = (ancestor: PullRequestRef, descendant: PullRequestRef): boolean | undefined => {
    if (!counted.has(ancestor.number) || !counted.has(descendant.number)) return undefined;
    if (ahead(ancestor) > 0) {
      if (ahead(descendant) <= ahead(ancestor)) return false;
      return commitSets.get(descendant.number)?.has(ancestor.headSha);
    }
    if (ancestor.headSha === baseSha) return diagnostics.get(descendant.number)!.commitsBehindBase === 0;
    return undefined;
  };

  const askGit: Array<[ancestor: PullRequestRef, descendant: PullRequestRef]> = [];
  for (let i = 0; i < group.length; i++) {
    for (let j = i + 1; j < group.length; j++) {
      if (group[i].headSha === group[j].headSha) continue;
      for (const [ancestor, descendant] of [[group[j], group[i]], [group[i], group[j]]]) {
        const diag = diagnostics.get(descendant.number)!;
        if (diag.stackedOnPR === ancestor.number) continue;
        const known = includes(ancestor, descendant);
        if (known) diag.includesCommitsOfPRs.push(ancestor.number);
        else if (known === undefined) askGit.push([ancestor, descendant]);
      }
    }
  }
  await mapWithConcurrency(askGit, concurrency, async ([ancestor, descendant]) => {
    const res = await budget.run((timeout) =>
      runner.exec(['merge-base', '--is-ancestor', ancestor.headSha, descendant.headSha], { timeout })
    );
    if (res?.exitCode === 0) diagnostics.get(descendant.number)!.includesCommitsOfPRs.push(ancestor.number);
  });
}
