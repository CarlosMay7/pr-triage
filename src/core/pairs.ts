import type { MergeEvaluation, PairRecord, PRDiagnostics } from '../types.js';
import type { MergeTask } from './batch-merge.js';
import { mapWithConcurrency } from './concurrency.js';
import type { AnalysisContext } from './context.js';
import { conflictFiles } from './evaluation.js';
import { landPullRequest } from './landing.js';
import { canInteract, type PathProfile } from './pruner.js';

/** Pairs that are merged at a time: with thousands of PRs there are millions, and they would not fit in memory. */
const PAIRS_PER_BLOCK = 10_000;

/** A PR that merges cleanly into the base and changes something. */
export interface LandablePr {
  diag: PRDiagnostics;
  /** The base after the PR lands. */
  treeOid: string;
  profile: PathProfile;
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

/** Merges with each other the PRs that could interact, and fills `subsumedByPRs`. */
export async function comparePairs(
  context: AnalysisContext,
  prs: LandablePr[],
  { maxFilesPerPR, isHotFile }: PairOptions
): Promise<{ pairs: PairRecord[]; prunedPairCount: number }> {
  const { base, budget, concurrency, mergeMethod, runner, skipped } = context;
  const { candidates, prunedPairCount } = selectPairs(context, prs, maxFilesPerPR);

  const landed = new Map<LandablePr, string>();
  await mapWithConcurrency([...new Set(candidates.flat())], concurrency, async (pr) => {
    const landing = { onto: base.sha, head: pr.diag.headSha, treeOid: pr.treeOid, prNumber: pr.diag.prNumber };
    const commit = await budget.run((timeout) => landPullRequest(runner, mergeMethod, landing, timeout));
    if (commit) landed.set(pr, commit);
  });

  const deadline = budget.phaseDeadline(0.7);
  const pairs: PairRecord[] = [];
  for (let i = 0; i < candidates.length; i += PAIRS_PER_BLOCK) {
    const block = candidates.slice(i, i + PAIRS_PER_BLOCK);
    for (const attempts of await mergePairs(context, block, landed, deadline)) {
      linkSubsumedPrs(attempts);
      for (const { first, second, evaluation } of attempts) {
        skipped.addFailure(evaluation, first.diag.prNumber, second.diag.prNumber);
      }
      const record = toRecord(attempts, isHotFile);
      if (record.evaluation.status !== 'timeout') pairs.push(record);
    }
  }
  return { pairs, prunedPairCount };
}

/** Leaves out the pairs that cannot interact, and the PRs with too many files. */
function selectPairs(
  { skipped }: AnalysisContext,
  prs: LandablePr[],
  maxFilesPerPR: number
): { candidates: Pair[]; prunedPairCount: number } {
  const isMega = ({ profile }: LandablePr): boolean => profile.changedFiles.size > maxFilesPerPR;
  skipped.add('mega_pr', ...prs.filter(isMega).map(({ diag }) => diag.prNumber));

  const comparable = prs.filter((pr) => !isMega(pr));
  const candidates: Pair[] = [];
  let prunedPairCount = 0;
  for (let i = 0; i < comparable.length; i++) {
    for (let j = i + 1; j < comparable.length; j++) {
      const [a, b] = [comparable[i], comparable[j]];
      if (canInteract(a.profile, b.profile)) candidates.push([a, b]);
      else prunedPairCount += 1;
    }
  }
  return { candidates, prunedPairCount };
}

/** Merges one PR of each pair after the other one has landed. */
async function mergePairs(
  { coordinator }: AnalysisContext,
  pairs: Pair[],
  landed: Map<LandablePr, string>,
  deadline: number
): Promise<Attempt[][]> {
  // When one of them is behind the base, the order can change the result, because Git finds other renames
  const ordersByPair = pairs.map(([a, b]): Pair[] =>
    a.diag.commitsBehindBase !== 0 || b.diag.commitsBehindBase !== 0 ? [[a, b], [b, a]] : [[a, b]]
  );
  const idOf = ([first, second]: Pair) => `${first.diag.prNumber}-${second.diag.prNumber}`;
  const labelOf = ({ diag }: LandablePr) => `#${diag.prNumber} (${diag.headRefName})`;
  const tasks = ordersByPair.flat().flatMap(([first, second]): MergeTask[] => {
    const ours = landed.get(first);
    const labels: [string, string] = [labelOf(first), labelOf(second)];
    return ours ? [{ id: idOf([first, second]), ours, theirs: second.diag.headSha, labels }] : [];
  });
  const evaluations = await coordinator.evaluateBatch(tasks, deadline);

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

const SEVERITY: Record<MergeEvaluation['status'], number> = { conflict: 3, error: 2, timeout: 1, clean: 0 };

/** The result of a pair is the worst one of its orders: between two conflicts, the one with more files that matter. */
function toRecord(attempts: Attempt[], isHotFile: (file: string) => boolean): PairRecord {
  const countRelevant = ({ evaluation }: Attempt): number =>
    conflictFiles(evaluation).filter((file) => !isHotFile(file)).length;
  const [worst] = attempts.toSorted(
    (a, b) => SEVERITY[b.evaluation.status] - SEVERITY[a.evaluation.status] || countRelevant(b) - countRelevant(a)
  );
  const isConflict = worst.evaluation.status === 'conflict';
  const isCleanInTheOtherOrder = attempts.some(({ evaluation }) => evaluation.status === 'clean');
  return {
    prA: worst.first.diag.prNumber,
    prB: worst.second.diag.prNumber,
    evaluation: worst.evaluation,
    ...(isConflict && isCleanInTheOtherOrder && { onlyInThisOrder: true }),
    ...(isConflict && countRelevant(worst) === 0 && { onlyIgnoredFiles: true }),
  };
}
