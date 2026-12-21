import { spawn } from 'node:child_process';
import * as os from 'node:os';
import { GitSandbox } from './git-sandbox.js';
import { MergeEvaluation } from '../types.js';
import { parseMergeTreeBlock } from './binary-parser.js';

export interface MergeTask {
  id: string;
  base?: string;
  branchA: string;
  branchB: string;
}

export interface BatchMergeOptions {
  cwd: string;
  sandbox?: GitSandbox;
  oidLabels?: Map<string, string>;
  timeoutMs?: number;
  concurrency?: number;
  deadlineMs?: number;
  now?: () => number;
}

export function getDefaultConcurrency(): number {
  const detected =
    typeof os.availableParallelism === 'function'
      ? os.availableParallelism()
      : os.cpus().length;
  return Math.max(1, Math.min(detected || 1, 4));
}

const SAFE_GIT_REF_REGEX = /^[^\s\0~^:?*[\]\\]+$/;

export function assertValidGitRef(ref: string, fieldName: string): void {
  if (!ref || !SAFE_GIT_REF_REGEX.test(ref) || ref.startsWith('-') || ref.includes('..')) {
    throw new Error(`Invalid git reference in ${fieldName}: "${ref}"`);
  }
}

export class BatchMergeCoordinator {
  private readonly cwd: string;
  private readonly sandbox?: GitSandbox;
  private readonly oidLabels?: Map<string, string>;
  private readonly timeoutMs: number;
  private readonly concurrency: number;
  private readonly deadlineMs?: number;
  private readonly now: () => number;

  constructor(options: BatchMergeOptions) {
    this.cwd = options.cwd;
    this.sandbox = options.sandbox;
    this.oidLabels = options.oidLabels;
    this.timeoutMs = options.timeoutMs ?? 30000;
    this.concurrency =
      options.concurrency !== undefined
        ? Math.max(1, Math.floor(Number.isFinite(options.concurrency) ? options.concurrency : 1))
        : getDefaultConcurrency();
    this.deadlineMs = options.deadlineMs;
    this.now = options.now ?? Date.now;
  }

  /**
   * Evaluates a batch of merge tasks across a pool of up to `concurrency`
   * git merge-tree worker processes, with per-worker crash recovery
   * (re-spawning on exit 128 / fatal) and optional deadline enforcement.
   */
  public async evaluateBatch(
    tasks: MergeTask[],
    deadlineMs?: number
  ): Promise<Map<string, MergeEvaluation>> {
    const results = new Map<string, MergeEvaluation>();
    if (tasks.length === 0) return results;

    // Validate all inputs against injection before spawning any workers
    for (const task of tasks) {
      if (task.base !== undefined) assertValidGitRef(task.base, 'base');
      assertValidGitRef(task.branchA, 'branchA');
      assertValidGitRef(task.branchB, 'branchB');
    }

    const effectiveDeadlineMs = deadlineMs ?? this.deadlineMs;

    // Fast path: deadline already exceeded before spawning any processes
    if (effectiveDeadlineMs !== undefined && this.now() >= effectiveDeadlineMs) {
      for (const task of tasks) {
        results.set(task.id, { status: 'timeout', timeoutMs: this.timeoutMs });
      }
      return results;
    }

    const workerCount = Math.min(this.concurrency, tasks.length);
    const chunks: MergeTask[][] = Array.from({ length: workerCount }, () => []);
    for (let i = 0; i < tasks.length; i++) {
      chunks[i % workerCount].push(tasks[i]);
    }

    const abortController = new AbortController();
    let chunkMaps: Map<string, MergeEvaluation>[];
    try {
      chunkMaps = await Promise.all(
        chunks.map((chunk) =>
          this.evaluateChunk(chunk, effectiveDeadlineMs, abortController.signal)
        )
      );
    } catch (err) {
      abortController.abort();
      throw err;
    }

    // Merge worker outputs back in original task order for determinism
    const mergedById = new Map<string, MergeEvaluation>();
    for (const chunkMap of chunkMaps) {
      for (const [id, evaluation] of chunkMap.entries()) {
        mergedById.set(id, evaluation);
      }
    }
    for (const task of tasks) {
      const evaluation = mergedById.get(task.id);
      if (evaluation) {
        results.set(task.id, evaluation);
      }
    }

    return results;
  }

  private computeEffectiveTimeoutMs(deadlineMs?: number): number | null {
    if (deadlineMs !== undefined) {
      const remaining = deadlineMs - this.now();
      if (remaining <= 0) {
        return null;
      }
      return this.timeoutMs > 0 ? Math.min(this.timeoutMs, remaining) : remaining;
    }
    return this.timeoutMs;
  }

  private async evaluateChunk(
    chunkTasks: MergeTask[],
    deadlineMs: number | undefined,
    signal: AbortSignal
  ): Promise<Map<string, MergeEvaluation>> {
    const chunkResults = new Map<string, MergeEvaluation>();
    let currentIndex = 0;

    while (currentIndex < chunkTasks.length) {
      if (signal.aborted) break;

      const effectiveTimeoutMs = this.computeEffectiveTimeoutMs(deadlineMs);
      if (effectiveTimeoutMs === null) {
        for (let i = currentIndex; i < chunkTasks.length; i++) {
          chunkResults.set(chunkTasks[i].id, {
            status: 'timeout',
            timeoutMs: this.timeoutMs,
          });
        }
        break;
      }

      const remainingTasks = chunkTasks.slice(currentIndex);
      const { evaluatedCount, errorOnCurrent, stderr } = await this.runWorkerChunk(
        remainingTasks,
        effectiveTimeoutMs,
        signal,
        (taskIndexInChunk, evaluation) => {
          const globalTask = remainingTasks[taskIndexInChunk];
          chunkResults.set(globalTask.id, evaluation);
        }
      );

      currentIndex += evaluatedCount;

      if (errorOnCurrent && currentIndex < chunkTasks.length) {
        // The task at currentIndex caused a crash
        const failedTask = chunkTasks[currentIndex];
        let reason: 'unrelated_histories' | 'missing_objects' | 'git_fatal' = 'git_fatal';
        const lowerStderr = stderr.toLowerCase();
        if (lowerStderr.includes('unrelated histories')) {
          reason = 'unrelated_histories';
        } else if (lowerStderr.includes('missing') || lowerStderr.includes('not found')) {
          reason = 'missing_objects';
        }

        chunkResults.set(failedTask.id, {
          status: 'error',
          reason,
          stderr: stderr.trim(),
        });

        // Skip the crashing task and continue with the next
        currentIndex += 1;
      }
    }

    return chunkResults;
  }

  private runWorkerChunk(
    chunkTasks: MergeTask[],
    timeoutMs: number,
    signal: AbortSignal,
    onEvaluation: (indexInChunk: number, evalResult: MergeEvaluation) => void
  ): Promise<{ evaluatedCount: number; errorOnCurrent: boolean; stderr: string }> {
    return new Promise((resolve, reject) => {
      const env = this.sandbox ? this.sandbox.getEnv() : process.env;
      const defaultArgs = this.sandbox ? this.sandbox.getDefaultArgs() : [];
      const args = [...defaultArgs, 'merge-tree', '--write-tree', '--stdin', '-z'];

      const child = spawn('git', args, {
        cwd: this.cwd,
        env,
        stdio: ['pipe', 'pipe', 'pipe'],
      });

      let stdoutBuffer = Buffer.alloc(0);
      let stderrText = '';
      let evaluatedCount = 0;
      let closed = false;
      let parseError: Error | null = null;
      let timer: NodeJS.Timeout | undefined;

      const onAbort = () => {
        if (closed) return;
        closed = true;
        cleanup();
        child.stdout.removeAllListeners('data');
        child.stderr.removeAllListeners('data');
        child.kill('SIGKILL');
        resolve({
          evaluatedCount,
          errorOnCurrent: false,
          stderr: 'Aborted',
        });
      };

      const cleanup = () => {
        if (timer) {
          clearTimeout(timer);
          timer = undefined;
        }
        signal.removeEventListener('abort', onAbort);
      };

      if (signal.aborted) {
        child.kill('SIGKILL');
        resolve({ evaluatedCount: 0, errorOnCurrent: false, stderr: 'Aborted' });
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });

      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          if (!closed) {
            closed = true;
            cleanup();
            child.stdout.removeAllListeners('data');
            child.stderr.removeAllListeners('data');
            child.kill('SIGKILL');
            // Mark remaining in chunk as timeout
            for (let i = evaluatedCount; i < chunkTasks.length; i++) {
              onEvaluation(i, { status: 'timeout', timeoutMs });
            }
            resolve({
              evaluatedCount: chunkTasks.length,
              errorOnCurrent: false,
              stderr: 'Operation timed out',
            });
          }
        }, timeoutMs);
      }

      // Handle EPIPE if git exits before stdin finishes writing
      child.stdin.on('error', (err: NodeJS.ErrnoException) => {
        if (closed) return;
        if (err.code !== 'EPIPE' && err.code !== 'ERR_STREAM_DESTROYED') {
          closed = true;
          cleanup();
          child.kill('SIGKILL');
          reject(err);
        }
      });

      // Write all chunk inputs
      const payload = chunkTasks
        .map((task) =>
          task.base
            ? `${task.base} -- ${task.branchA} ${task.branchB}\n`
            : `${task.branchA} ${task.branchB}\n`
        )
        .join('');

      child.stdin.end(payload);

      child.stdout.on('data', (chunk: Buffer) => {
        if (parseError || closed) return;
        stdoutBuffer = Buffer.concat([stdoutBuffer, chunk]);

        // Try to parse as many blocks as possible
        let offset = 0;
        while (offset < stdoutBuffer.length && evaluatedCount < chunkTasks.length) {
          try {
            const parsed = parseMergeTreeBlock(stdoutBuffer, offset, this.oidLabels);
            if (!parsed) break; // Incomplete block, wait for more data

            onEvaluation(evaluatedCount, parsed.evaluation);
            evaluatedCount++;
            offset += parsed.bytesConsumed;
          } catch (err) {
            parseError = err instanceof Error ? err : new Error(String(err));
            child.kill('SIGKILL');
            break;
          }
        }

        if (offset > 0) {
          stdoutBuffer =
            offset === stdoutBuffer.length
              ? Buffer.alloc(0)
              : Buffer.from(stdoutBuffer.subarray(offset));
        }
      });

      child.stderr.on('data', (chunk: Buffer) => {
        stderrText += chunk.toString('utf8');
      });

      child.on('error', (err) => {
        if (closed) return;
        closed = true;
        cleanup();
        reject(err);
      });

      child.on('close', (code) => {
        if (closed) return;
        closed = true;
        cleanup();

        if (parseError) {
          return reject(parseError);
        }

        const errorOnCurrent =
          ((code ?? 0) !== 0 || evaluatedCount < chunkTasks.length) &&
          evaluatedCount < chunkTasks.length;

        resolve({
          evaluatedCount,
          errorOnCurrent,
          stderr: stderrText || (evaluatedCount < chunkTasks.length ? 'Unexpected EOF from git merge-tree' : ''),
        });
      });
    });
  }
}
