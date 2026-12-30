/** The waits of the package: how long each is, a pause a signal cuts short, and a bound on how long an answer is waited for. */

export interface Times {
  /** The most one request takes; a start has the time of its statement. */
  readonly requestMs: number;
  /** The pauses before a read is sent again; after the last one it fails. */
  readonly repeatPausesMs: readonly number[];
  /** How long the end of the session waits for the login to be ended. */
  readonly logoutMs: number;
  /** The first pauses between two questions after a job; the later ones are a second, and two after a minute. */
  readonly pollPausesMs: readonly number[];
  /**
   * The longest a cancel, a close or a call whose time ran out waits for the end of a statement. Studio waits ten
   * seconds more than a statement's own time, so the package's own sentence arrives before Studio's.
   */
  readonly endMs: number;
}

/** The times of the published package; a test puts shorter ones in their place. */
export const TIMES: Times = Object.freeze({
  requestMs: 30_000,
  repeatPausesMs: Object.freeze([250, 500, 1_000]),
  logoutMs: 2_000,
  pollPausesMs: Object.freeze([100, 200, 400, 800]),
  endMs: 9_000,
});

/** Resolves after `ms`, or as soon as one of `signals` fires; the caller reads which. */
export function pause(ms: number, ...signals: readonly AbortSignal[]): Promise<void> {
  if (ms <= 0 || signals.some(({ aborted }) => aborted)) return Promise.resolve();
  return new Promise((resolve) => {
    const end = (): void => {
      clearTimeout(timer);
      for (const signal of signals) signal.removeEventListener("abort", end);
      resolve();
    };
    const timer = setTimeout(end, ms);
    for (const signal of signals) signal.addEventListener("abort", end, { once: true });
  });
}

/** What `work` answers within `ms`, or undefined where it takes longer; `work` goes on, and its caller holds it. */
export async function within<T>(ms: number, work: Promise<T>): Promise<T | undefined> {
  const over = new AbortController();
  try {
    return await Promise.race([work, pause(ms, over.signal).then(() => undefined)]);
  } finally {
    over.abort();
  }
}
