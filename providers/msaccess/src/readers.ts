/** The readers of one session, which a close of the session ends all at once, those that wait for a turn too. */
import type { CallContext } from "@libredb/provider-sdk/calls";
import { type Reader, type ReaderHost, startReader } from "./child";
import type { ConnectionOptions } from "./connection-options";
import type { Work } from "./errors";
import type { Answered, Asked, Operation } from "./messages";

type Call = Pick<CallContext, "env" | "signal" | "deadline">;

export interface Readers {
  /** Starts a reader for `work`, ended by the call, by `stopped` and with the session. */
  start(work: Work, call: Call, stopped?: AbortSignal): Promise<Reader>;
  /** One answer of a reader that is ended behind it. */
  look<Op extends Operation>(call: Call, asked: Asked<Op>): Promise<Answered<Op>>;
  /** Ends every reader, and waits until each is gone. */
  close(): Promise<void>;
}

export function createReaders(host: ReaderHost, { path, password }: ConnectionOptions): Readers {
  const closing = new AbortController();
  const live = new Set<Promise<void>>();

  function start(work: Work, { env, signal, deadline }: Call, stopped?: AbortSignal): Promise<Reader> {
    const signals = [signal, closing.signal, ...(stopped === undefined ? [] : [stopped])];
    const started = startReader(host, { path, password, env, work, deadline, signal: AbortSignal.any(signals) });
    const over = started.then(
      ({ gone }) => gone,
      () => undefined,
    );
    live.add(over);
    void over.then(() => live.delete(over));
    return started;
  }

  return {
    start,
    async look(call, asked) {
      const reader = await start("look", call);
      try {
        return await reader.ask(asked);
      } finally {
        await reader.end();
      }
    },
    async close() {
      closing.abort();
      await Promise.all(live);
    },
  };
}
