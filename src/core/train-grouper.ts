import type { MergeTrainCandidate, PairRecord } from '../types.js';
import { GitTimeoutError } from './budget.js';
import type { AnalysisContext } from './context.js';
import { landPullRequest } from './landing.js';
import type { LandablePr } from './pairs.js';

interface Train {
  prNumbers: number[];
  /** Commit with every PR of the train landed. */
  tip: string;
  treeOid: string;
  files: Set<string>;
}

/**
 * Groups PRs that can land one after another. Each PR joins the first train it really merges into, on top of
 * everything already there: compatible pairs are not enough, because two PRs can empty a directory together
 * where a third one adds a file.
 *
 * @param prs from the lowest to the highest number, which is the order in which they are tried
 */
export async function groupIntoTrains(
  { base, mergeMethod, runner, coordinator, budget, skipped }: AnalysisContext,
  prs: LandablePr[],
  pairs: PairRecord[]
): Promise<MergeTrainCandidate[]> {
  // In the order of each pair: a conflict that only happens when the higher number lands first does not matter here
  const incompatible = new Set(
    pairs
      .filter(({ status }) => status.state === 'skipped' || status.evaluation.status !== 'clean')
      .map(({ prA, prB }) => `${prA}-${prB}`)
  );

  const trains: Train[] = [];
  const place = async ({ diag, treeOid, profile }: LandablePr, timeout: number): Promise<true> => {
    const files = profile?.changedFiles ?? new Set<string>();
    const land = (onto: string, tree: string) =>
      landPullRequest(runner, mergeMethod, { onto, head: diag.headSha, treeOid: tree, prNumber: diag.prNumber }, timeout);

    for (const train of trains) {
      if (train.prNumbers.some((n) => incompatible.has(`${n}-${diag.prNumber}`))) continue;
      const step = [{ id: 'step', ours: train.tip, theirs: diag.headSha }];
      // A share of the time, so that one slow merge cannot use it all
      const result = (await coordinator.evaluateBatch(step, budget.phaseDeadline(0.25))).get('step')!;
      if (budget.exceeded()) throw new GitTimeoutError('No time left to build the trains');
      if (result.status !== 'clean') continue;
      train.tip = await land(train.tip, result.treeOid);
      train.treeOid = result.treeOid;
      train.prNumbers.push(diag.prNumber);
      train.files = train.files.union(files);
      return true;
    }
    const tip = await land(base.sha, treeOid);
    trains.push({ prNumbers: [diag.prNumber], tip, treeOid, files });
    return true;
  };

  for (const [i, pr] of prs.entries()) {
    if (await budget.run((timeout) => place(pr, timeout))) continue;
    skipped.add('time_budget_exceeded', ...prs.slice(i).map(({ diag }) => diag.prNumber));
    break;
  }
  return trains.map((train) => ({
    orderedPrNumbers: train.prNumbers,
    combinedTreeOid: train.treeOid,
    touchedFilesCount: train.files.size,
  }));
}
