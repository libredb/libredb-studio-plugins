/**
 * One bounded window of a ChirpStack stream. A stream sends the last entries ChirpStack retained of the device or
 * gateway, ten by its default, then waits for more and never ends by itself, so the window ends it: at its time, at its
 * number of entries, past the client's byte cap, or with its caller.
 */
import type { StreamEntry, StreamMethod } from "./messages";
import type { Reads } from "./reads";

/** How long past the window the call itself may last, which ends a stream whose cancel never reached it. */
const CALL_GRACE_MS = 5_000;
const DEADLINE_EXCEEDED = 4;

export interface WindowBounds {
  readonly windowMs: number;
  /** The most entries read. */
  readonly limit: number;
  readonly signal: AbortSignal;
}

export interface WindowAnswer {
  /** In the order they came: oldest first. */
  readonly entries: readonly StreamEntry[];
  /** What ended the window: its time, its limit, the byte cap, or the server or a proxy before it. */
  readonly end: "time" | "limit" | "bytes" | "server";
}

/** Reads one window. A failure of the stream, the caller's cancel included, rejects as gRPC raised it. */
export async function readWindow(
  reads: Reads,
  method: StreamMethod,
  request: object,
  bounds: WindowBounds,
): Promise<WindowAnswer> {
  const stream = reads.stream(method, request, {
    deadline: Date.now() + bounds.windowMs + CALL_GRACE_MS,
    signal: bounds.signal,
  });
  const entries: StreamEntry[] = [];
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    stream.cancel();
  }, bounds.windowMs);
  try {
    while (entries.length < bounds.limit) {
      const entry = await stream.read();
      if (entry === undefined) return { entries, end: timedOut ? "time" : stream.truncated ? "bytes" : "server" };
      entries.push(entry.value);
    }
    return { entries, end: "limit" };
  } catch (error) {
    if ((error as { readonly code?: unknown } | undefined)?.code !== DEADLINE_EXCEEDED) throw error;
    return { entries, end: "server" };
  } finally {
    clearTimeout(timer);
    stream.cancel();
  }
}
