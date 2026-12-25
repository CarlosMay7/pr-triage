import { spawn } from 'node:child_process';
import * as os from 'node:os';
import type { MergeEvaluation } from '../types.js';
import { parseMergeTreeBlock } from './binary-parser.js';
import { clampTimer } from './budget.js';
import { mapWithConcurrency } from './concurrency.js';
import { isInconclusive } from './evaluation.js';
import { assertOid } from './git-runner.js';
import type { GitSandbox } from './git-sandbox.js';

const MAX_PROCESSES = 4;
/** Merges per process. Before Git 2.49, it prints nothing until the end, so a crash loses the whole batch. */
const MAX_BATCH = 10;
const MIN_STALL_MS = 1000;
const RECORD_END = Buffer.from([0, 0]);

/** Merges commit `theirs` into commit `ours`; Git finds the merge base. */
export interface MergeTask {
  id: string;
  ours: string;
  theirs: string;
  /** Names shown in conflict messages instead of the two OIDs. */
  labels?: [ours: string, theirs: string];
}

export interface BatchMergeOptions {
  sandbox: GitSandbox;
  concurrency?: number;
  now?: () => number;
}

interface Limits {
  deadlineMs: number;
  /** Longest time without a new result. */
  stallMs: number;
  signal: AbortSignal;
}

interface ProcessRun {
  /** Results in the order of the tasks. There are fewer than tasks if the process stopped before the end. */
  results: MergeEvaluation[];
  /** Why it stopped. */
  failure: MergeEvaluation;
  /** True when finished results may have been lost, so the next task is not necessarily to blame. */
  culpritUnknown: boolean;
}

export function getDefaultConcurrency(): number {
  return Math.max(1, Math.min(os.availableParallelism(), MAX_PROCESSES));
}

/** Runs many merges through a few `git merge-tree --stdin` processes. */
export class BatchMergeCoordinator {
  private readonly concurrency: number;
  private readonly now: () => number;

  constructor(private readonly options: BatchMergeOptions) {
    this.concurrency = Math.max(1, options.concurrency ?? getDefaultConcurrency());
    this.now = options.now ?? Date.now;
  }

  /** Every task gets an evaluation, in task order. A merge that fails or hangs does not affect the others. */
  public async evaluateBatch(
    tasks: MergeTask[],
    deadlineMs = Number.POSITIVE_INFINITY
  ): Promise<Map<string, MergeEvaluation>> {
    for (const { ours, theirs } of tasks) {
      assertOid(ours, 'commit OID');
      assertOid(theirs, 'commit OID');
    }
    const size = Math.min(MAX_BATCH, Math.ceil(tasks.length / this.concurrency));
    const batches: MergeTask[][] = [];
    for (let i = 0; i < tasks.length; i += size) batches.push(tasks.slice(i, i + size));

    const abort = new AbortController();
    const limits: Limits = {
      deadlineMs,
      // A slow merge may use all the time only when no other one is waiting
      stallMs: tasks.length > 1 ? Math.max(MIN_STALL_MS, (deadlineMs - this.now()) / 4) : Number.POSITIVE_INFINITY,
      signal: abort.signal,
    };
    try {
      const results = await mapWithConcurrency(batches, this.concurrency, (batch) => this.runBatch(batch, limits));
      return new Map(results.flat().map((evaluation, i) => [tasks[i].id, evaluation]));
    } catch (err) {
      abort.abort();
      throw err;
    }
  }

  private async runBatch(tasks: MergeTask[], limits: Limits): Promise<MergeEvaluation[]> {
    const results: MergeEvaluation[] = [];
    let oneByOne = false;
    let repeated: MergeTask | undefined;
    while (results.length < tasks.length) {
      if (this.now() >= limits.deadlineMs) {
        results.push({ status: 'timeout' });
        continue;
      }
      const batch = tasks.slice(results.length, oneByOne ? results.length + 1 : undefined);
      const run = await this.mergeTree(batch, limits);
      results.push(...run.results);
      if (run.results.length === batch.length) continue;

      const failed = tasks[results.length];
      if (run.culpritUnknown && batch.length > 1) {
        // Repeat one task at a time until the one that fails is found
        oneByOne = true;
      } else if (run.failure.status === 'error' && isInconclusive(run.failure) && repeated !== failed) {
        // It can be temporary: a download that is cut or, in Windows, two processes writing the same object
        repeated = failed;
        oneByOne = true;
      } else {
        results.push(run.failure);
        oneByOne = false;
      }
    }
    return results;
  }

  private mergeTree(tasks: MergeTask[], { deadlineMs, stallMs, signal }: Limits): Promise<ProcessRun> {
    const { sandbox } = this.options;
    return new Promise((resolve, reject) => {
      const child = spawn('git', ['merge-tree', '--write-tree', '--stdin', '-z'], {
        cwd: sandbox.emptyWorkTree,
        env: sandbox.getMergeEnv(),
        signal: AbortSignal.any([signal, sandbox.signal]),
        killSignal: 'SIGKILL',
      });
      const results: MergeEvaluation[] = [];
      let pending: Buffer[] = [];
      let stderr = '';
      let timer: NodeJS.Timeout | undefined;
      let stopped = false;

      const stop = (failure: MergeEvaluation, culpritUnknown: boolean): void => {
        if (stopped) return;
        stopped = true;
        clearTimeout(timer);
        child.kill('SIGKILL');
        // A blob download started by git may still hold the pipes open
        child.stdout.destroy();
        child.stderr.destroy();
        resolve({ results, failure, culpritUnknown });
      };
      const restartTimer = (): void => {
        clearTimeout(timer);
        const limit = clampTimer(Math.min(stallMs, deadlineMs - this.now()));
        timer = setTimeout(() => stop({ status: 'timeout' }, true), limit);
      };
      const readResults = (): void => {
        const buffer = Buffer.concat(pending);
        let offset = 0;
        try {
          while (offset < buffer.length && results.length < tasks.length) {
            const block = parseMergeTreeBlock(buffer, offset);
            if (!block) break;
            results.push(relabel(block.evaluation, tasks[results.length]));
            offset = block.end;
          }
        } catch (err) {
          stop({ status: 'error', reason: 'git_fatal', stderr: String(err) }, true);
          return;
        }
        pending = [buffer.subarray(offset)];
        if (offset > 0) restartTimer();
      };

      child.stdout.on('data', (chunk: Buffer) => {
        if (stopped) return;
        const last = pending.at(-1);
        pending.push(chunk);
        const splitEnd = last?.at(-1) === 0 && chunk[0] === 0;
        // Almost every record ends in two NULs: without them there is nothing new to parse
        if (splitEnd || chunk.includes(RECORD_END)) readResults();
      });
      child.stderr.on('data', (chunk: Buffer) => {
        stderr += chunk.toString('utf8');
      });
      child.on('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
      child.on('close', (code, killedBy) => {
        if (stopped) return;
        readResults(); // a record with submodule advice (Git 2.39-2.44) ends in a single NUL
        // 128 is how git reports that it cannot do the next merge. In any other case, like when it is killed,
        // there can be finished merges that it did not print.
        const isNextToBlame = code === 128 && pending.every((chunk) => chunk.length === 0);
        stop(
          toFailure(stderr.trim() || `git merge-tree ended early (${killedBy ?? `exit ${code}`})`),
          !isNextToBlame
        );
      });

      child.stdin.on('error', () => {
        // git ended before reading everything: 'close' handles it
      });
      child.stdin.end(tasks.map(({ ours, theirs }) => `${ours} ${theirs}\n`).join(''));
      restartTimer();
    });
  }
}

function relabel(evaluation: MergeEvaluation, { ours, theirs, labels }: MergeTask): MergeEvaluation {
  if (evaluation.status !== 'conflict' || !labels) return evaluation;
  return {
    ...evaluation,
    conflicts: evaluation.conflicts.map((conflict) => ({
      ...conflict,
      message: conflict.message.replaceAll(ours, labels[0]).replaceAll(theirs, labels[1]),
    })),
  };
}

function toFailure(stderr: string): MergeEvaluation {
  let reason: 'unrelated_histories' | 'missing_objects' | 'git_fatal' = 'git_fatal';
  if (/unrelated histories/i.test(stderr)) reason = 'unrelated_histories';
  else if (/unable to read|not something we can merge|could not fetch|bad object|missing/i.test(stderr)) {
    reason = 'missing_objects';
  }
  return { status: 'error', reason, stderr };
}
