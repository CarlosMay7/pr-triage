/** Longest delay Node timers support; larger values would fire immediately. */
const MAX_TIMER_MS = 2 ** 31 - 1;

export const clampTimer = (ms: number): number => Math.min(Math.max(0, ms), MAX_TIMER_MS);

export class GitTimeoutError extends Error {}

/** Wall-clock budget shared by every phase of an analysis. */
export class Budget {
  private readonly deadlineMs: number;

  constructor(
    totalMs: number,
    public readonly now: () => number = Date.now
  ) {
    this.deadlineMs = now() + totalMs;
  }

  public remaining(): number {
    return Math.max(0, this.deadlineMs - this.now());
  }

  public exceeded(): boolean {
    return this.remaining() === 0;
  }

  /** Deadline that leaves part of the time for later phases, so that one slow PR cannot use it all. */
  public phaseDeadline(share: number): number {
    return this.now() + this.remaining() * share;
  }

  /**
   * Runs `fn` with a part of the time that is left, for the same reason. Returns undefined if that is not
   * enough: the caller has to report what is missing.
   */
  public async run<T>(fn: (timeoutMs: number) => Promise<T>): Promise<T | undefined> {
    if (this.exceeded()) return undefined;
    try {
      return await fn(this.remaining() / 4);
    } catch (err) {
      if (err instanceof GitTimeoutError) return undefined;
      throw err;
    }
  }
}
