import type { MergeEvaluation, PairRecord, PRDiagnostics } from '../types.js';
import type { MergeTask } from './batch-merge.js';
import { mapWithConcurrency } from './concurrency.js';
import type { AnalysisContext } from './context.js';
import { conflictFiles } from './evaluation.js';
import { landPullRequest } from './landing.js';
import { canInteract, type PathProfile } from './pruner.js';

/** A PR that merges cleanly into the base and changes something. */
export interface LandablePr {
  diag: PRDiagnostics;
  /** The base after the PR lands. */
  treeOid: string;
  /** Undefined when there was no time to read it. */
  profile?: PathProfile;
}

export interface PairOptions {
  maxFilesPerPR: number;
  isHotFile: (file: string) => boolean;
}

/** One PR merged after another one. */
interface Attempt {
  first: LandablePr;
  second: LandablePr;
  evaluation: MergeEvaluation;
}

type Pair = [LandablePr, LandablePr];

/** The result that decides about a pair is the worst one. */
const SEVERITY: Record<MergeEvaluation['status'], number> = { conflict: 3, error: 2, timeout: 1, clean: 0 };

/** Merges with each other the PRs that could interact, and fills `subsumedByPRs`. */
export async function comparePairs(
  context: AnalysisContext,
  prs: LandablePr[],
  options: PairOptions
): Promise<{ pairs: PairRecord[]; prunedPairCount: number }> {
  const { skipped } = context;
  const { candidates, pairs, prunedPairCount } = selectPairs(context, prs, options);

  for (const attempts of await mergePairs(context, candidates)) {
    linkSubsumedPrs(attempts);
    const worst = attempts.toSorted((a, b) => SEVERITY[b.evaluation.status] - SEVERITY[a.evaluation.status])[0];
    const { evaluation } = worst;
    const [prA, prB] = [worst.first.diag.prNumber, worst.second.diag.prNumber];
    if (evaluation.status === 'timeout') {
      skipped.add('time_budget_exceeded', prA, prB);
      pairs.push({ prA, prB, status: { state: 'skipped', reason: 'time_budget_exceeded' } });
      continue;
    }
    if (evaluation.status === 'error') skipped.add('evaluation_error', prA, prB);
    const files = conflictFiles(evaluation);
    const onlyInThisOrder = files.length > 0 && attempts.some((attempt) => attempt.evaluation.status === 'clean');
    const onlyIgnoredFiles = files.length > 0 && files.every(options.isHotFile);
    pairs.push({
      prA,
      prB,
      status: {
        state: 'evaluated',
        evaluation,
        ...(onlyInThisOrder && { onlyInThisOrder }),
        ...(onlyIgnoredFiles && { onlyIgnoredFiles }),
      },
    });
  }
  return { pairs, prunedPairCount };
}

/** Separates the pairs that have to be merged from the ones that cannot interact or have too many files. */
function selectPairs(
  { skipped }: AnalysisContext,
  prs: LandablePr[],
  { maxFilesPerPR }: PairOptions
): { candidates: Pair[]; pairs: PairRecord[]; prunedPairCount: number } {
  const megaPrs = new Set(prs.filter((pr) => pr.profile && pr.profile.changedFiles.size > maxFilesPerPR));
  skipped.add('mega_pr', ...[...megaPrs].map((pr) => pr.diag.prNumber));

  const candidates: Pair[] = [];
  const pairs: PairRecord[] = [];
  let prunedPairCount = 0;
  for (let i = 0; i < prs.length; i++) {
    for (let j = i + 1; j < prs.length; j++) {
      const [a, b] = [prs[i], prs[j]];
      const [prA, prB] = [a.diag.prNumber, b.diag.prNumber];
      // Listing each pair here would give a huge report when the time runs out with thousands of PRs
      if (!a.profile || !b.profile) skipped.add('time_budget_exceeded', prA, prB);
      else if (megaPrs.has(a) || megaPrs.has(b)) {
        pairs.push({ prA, prB, status: { state: 'skipped', reason: 'mega_pr' } });
      } else if (canInteract(a.profile, b.profile)) candidates.push([a, b]);
      else prunedPairCount += 1;
    }
  }
  return { candidates, pairs, prunedPairCount };
}

/** Lands one PR of each pair on the base and merges the other one after it. */
async function mergePairs(
  { base, budget, coordinator, runner, mergeMethod, concurrency }: AnalysisContext,
  candidates: Pair[]
): Promise<Attempt[][]> {
  // When one of them is behind the base, the order can change the result, because Git finds other renames
  const ordersByPair = candidates.map(([a, b]): Pair[] =>
    a.diag.commitsBehindBase !== 0 || b.diag.commitsBehindBase !== 0 ? [[a, b], [b, a]] : [[a, b]]
  );
  const landed = new Map<LandablePr, string>();
  const firsts = new Set(ordersByPair.flat().map(([first]) => first));
  await mapWithConcurrency([...firsts], concurrency, async (pr) => {
    const landing = { onto: base.sha, head: pr.diag.headSha, treeOid: pr.treeOid, prNumber: pr.diag.prNumber };
    const commit = await budget.run((timeout) => landPullRequest(runner, mergeMethod, landing, timeout));
    if (commit) landed.set(pr, commit);
  });

  const idOf = ([first, second]: Pair) => `${first.diag.prNumber}-${second.diag.prNumber}`;
  const labelOf = ({ diag }: LandablePr) => `#${diag.prNumber} (${diag.headRefName})`;
  const tasks = ordersByPair.flat().flatMap(([first, second]): MergeTask[] => {
    const ours = landed.get(first);
    const labels: [string, string] = [labelOf(first), labelOf(second)];
    return ours ? [{ id: idOf([first, second]), ours, theirs: second.diag.headSha, labels }] : [];
  });
  const evaluations = await coordinator.evaluateBatch(tasks, budget.phaseDeadline(0.7));

  return ordersByPair.map((orders) =>
    orders.map(([first, second]) => ({
      first,
      second,
      evaluation: evaluations.get(idOf([first, second])) ?? { status: 'timeout' },
    }))
  );
}

/** A PR is subsumed by another one when it changes nothing after it. */
function linkSubsumedPrs(attempts: Attempt[]): void {
  for (const { first, second, evaluation } of attempts) {
    // PRs with the same result are reported as identical
    if (evaluation.status !== 'clean' || first.treeOid === second.treeOid) continue;
    if (evaluation.treeOid === first.treeOid) second.diag.subsumedByPRs.push(first.diag.prNumber);
    // If the other order was not tried, it is because it gives the same result
    const isSameInBothOrders = attempts.length === 1;
    if (isSameInBothOrders && evaluation.treeOid === second.treeOid) {
      first.diag.subsumedByPRs.push(second.diag.prNumber);
    }
  }
}
