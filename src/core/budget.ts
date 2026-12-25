/** Longest delay Node timers support; larger values would fire immediately. */
const MAX_TIMER_MS = 2 ** 31 - 1;

export const clampTimer = (ms: number): number => Math.min(Math.max(0, ms), MAX_TIMER_MS);

export class GitTimeoutError extends Error {}

/** Wall-clock budget shared by every phase of an analysis. */
export class Budget {
  private hit = false;
  private readonly deadlineMs: number;

  constructor(
    totalMs: number,
    public readonly now: () => number = Date.now
  ) {
    this.deadlineMs = now() + totalMs;
  }

  /** True once something had to be left out for lack of time. */
  public get partial(): boolean {
    return this.hit;
  }

  public markExceeded(): void {
    this.hit = true;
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

  /** Runs `fn` with the time that is left. Returns undefined, and marks the run partial, if it does not fit. */
  public async run<T>(fn: (timeoutMs: number) => Promise<T>): Promise<T | undefined> {
    const timeoutMs = this.remaining();
    if (timeoutMs > 0) {
      try {
        return await fn(timeoutMs);
      } catch (err) {
        if (!(err instanceof GitTimeoutError)) throw err;
      }
    }
    this.markExceeded();
    return undefined;
  }
}
