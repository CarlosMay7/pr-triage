import * as crypto from 'node:crypto';
import type { MergeMethod, MergeTrainCandidate, PairRecord } from '../types.js';
import type { BatchMergeCoordinator } from './batch-merge.js';
import { GitTimeoutError, type Budget } from './budget.js';
import type { GitRunner } from './git-runner.js';
import { landPullRequest } from './landing.js';
import type { PathProfile } from './pruner.js';

export interface TrainInput {
  /** PRs that merge cleanly into the base on their own, in the order to try them. */
  prs: Array<{ number: number; headSha: string; treeOid: string; profile?: PathProfile }>;
  pairs: PairRecord[];
  baseSha: string;
  mergeMethod: MergeMethod;
}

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
 * PRs left when the time runs out are returned in `unplaced`.
 */
export async function groupIntoTrains(
  runner: GitRunner,
  coordinator: BatchMergeCoordinator,
  budget: Budget,
  { prs, pairs, baseSha, mergeMethod }: TrainInput
): Promise<{ trains: MergeTrainCandidate[]; unplaced: number[] }> {
  const incompatible = new Set<string>();
  for (const { prA, prB, status } of pairs) {
    if (status.state === 'skipped' || status.evaluation.status !== 'clean') {
      incompatible.add(`${prA}-${prB}`).add(`${prB}-${prA}`);
    }
  }

  const trains: Train[] = [];
  let placed = 0;
  for (const pr of prs) {
    const files = pr.profile?.changedFiles ?? new Set();
    const isPlaced = await budget.run(async (timeout) => {
      const land = (onto: string, treeOid: string) =>
        landPullRequest(runner, mergeMethod, { onto, head: pr.headSha, treeOid, prNumber: pr.number }, timeout);

      for (const train of trains) {
        if (train.prNumbers.some((n) => incompatible.has(`${n}-${pr.number}`))) continue;
        const step = [{ id: 'step', ours: train.tip, theirs: pr.headSha }];
        // A share of the time, so that one slow merge cannot use it all
        const result = (await coordinator.evaluateBatch(step, budget.phaseDeadline(0.25))).get('step')!;
        if (budget.exceeded()) throw new GitTimeoutError('No time left to build the trains');
        if (result.status !== 'clean') continue;
        train.tip = await land(train.tip, result.treeOid);
        train.treeOid = result.treeOid;
        train.prNumbers.push(pr.number);
        for (const file of files) train.files.add(file);
        return true;
      }
      const tip = await land(baseSha, pr.treeOid);
      trains.push({ prNumbers: [pr.number], tip, treeOid: pr.treeOid, files: new Set(files) });
      return true;
    });
    if (!isPlaced) break;
    placed += 1;
  }

  return {
    trains: trains.map((train) => ({
      groupId: `train-${crypto.createHash('sha256').update(train.prNumbers.join(',')).digest('hex').slice(0, 8)}`,
      orderedPrNumbers: train.prNumbers,
      combinedTreeOid: train.treeOid,
      touchedFilesCount: train.files.size,
    })),
    unplaced: prs.slice(placed).map((pr) => pr.number),
  };
}
