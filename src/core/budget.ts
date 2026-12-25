export class GitTimeoutError extends Error {}

export function isTimeoutError(err: unknown): boolean {
  return err instanceof GitTimeoutError || (err instanceof Error && /timed out/i.test(err.message));
}

/** Wall-clock budget shared by every phase of a run. */
export class Budget {
  private hit = false;

  constructor(
    private readonly opts: {
      deadlineMs?: number;
      timeoutMs?: number;
      now?: () => number;
      onExceeded?: () => void;
    }
  ) {}

  public get partial(): boolean {
    return this.hit;
  }

  public markExceeded(): void {
    this.hit = true;
    this.opts.onExceeded?.();
  }

  public exceeded(): boolean {
    return this.opts.deadlineMs !== undefined && this.now() >= this.opts.deadlineMs;
  }

  public remaining(): number | undefined {
    const { deadlineMs, timeoutMs } = this.opts;
    if (deadlineMs === undefined) return timeoutMs;
    const left = Math.max(0, deadlineMs - this.now());
    return timeoutMs ? Math.min(timeoutMs, left) : left;
  }

  /** Runs `fn` with the time that is left; returns undefined and marks the run partial if there is none or git times out. */
  public async run<T>(fn: (timeoutMs?: number) => Promise<T>): Promise<T | undefined> {
    if (!this.exceeded()) {
      try {
        return await fn(this.remaining());
      } catch (err) {
        if (!isTimeoutError(err)) throw err;
      }
    }
    this.markExceeded();
    return undefined;
  }

  private now(): number {
    return (this.opts.now ?? Date.now)();
  }
}
