/**
 * A fake result of the Bolt driver, for tests that run the real Bolt client over a fake driver module.
 *
 * The client reads a connection's messages through its own reader (src/bolt-messages.ts), and holds that reader back
 * while a run's rows wait. So the fake result hands each event over as a message of one connection, made with the
 * reader the client's configuration gives, and waits where the client has its socket wait.
 */
import type { BoltDriverConfig, BoltObserver, BoltRecord, BoltResult } from "../../src/bolt-client";
import { RECORD, SUCCESS } from "./packstream";

/** What one run serves. */
export interface FakeRun {
  readonly keys: readonly string[];
  readonly count: number;
  /** The record at `index`, made only when it is handed over, so a cut is visible. */
  readonly record: (index: number) => BoltRecord;
  readonly queryType: string;
  /** The failure after the records, in the place of the end. */
  readonly failure?: unknown;
  /** Nothing comes until the session closes, which fails the result with this. */
  readonly hang?: unknown;
}

/** What the client read of a run. */
export interface FakeRunLog {
  /** How many records were handed over. */
  yielded: number;
  /** How often the result's end was. */
  completed: number;
}

/** The result of `run` over a connection of its own, until `closed` settles. */
export function fakeResult(
  config: Pick<BoltDriverConfig, "createDechunker">,
  run: FakeRun,
  log: FakeRunLog,
  closed: Promise<void>,
): BoltResult {
  const events: (() => void)[] = [];
  let goOn: (() => void) | undefined;
  let waiting: Promise<void> | undefined;
  const socket = {
    pause() {
      ({ promise: waiting, resolve: goOn } = Promise.withResolvers<void>());
    },
    resume() {
      waiting = undefined;
      goOn?.();
    },
  };
  const channel = {
    _conn: socket,
    startReceiveTimeout: () => undefined,
    stopReceiveTimeout: () => undefined,
    close: async () => undefined,
  };
  const reader = config.createDechunker(channel, (message) => message);
  reader.onmessage = (message) => events[(message as Buffer).readUInt32BE(2)]!();
  /** Has `event` run as the message of `signature`: a record's, or another. */
  const deliver = (signature: number, event: () => void) => {
    const frame = Buffer.of(0, 6, 0xb1, signature, 0, 0, 0, 0, 0, 0);
    frame.writeUInt32BE(events.push(event) - 1, 4);
    reader.write({ remaining: () => frame.length, readSlice: () => ({ _buffer: frame }) });
  };

  async function serve(observer: BoltObserver): Promise<void> {
    let open = true;
    const over = closed.then(() => {
      open = false;
    });
    await Promise.resolve();
    if (run.hang !== undefined) {
      await over;
      observer.onError(run.hang);
      return;
    }
    deliver(SUCCESS, () => observer.onKeys(run.keys));
    for (let index = 0; index < run.count; index++) {
      // oxlint-disable-next-line no-await-in-loop -- one record after the other, as a socket brings them.
      await (waiting === undefined ? Promise.resolve() : Promise.race([waiting, over]));
      if (!open) return;
      deliver(RECORD, () => {
        log.yielded++;
        observer.onNext(run.record(index));
      });
    }
    deliver(SUCCESS, () => {
      if (run.failure !== undefined) return observer.onError(run.failure);
      log.completed++;
      observer.onCompleted({ queryType: run.queryType });
    });
  }
  return { subscribe: (observer) => void serve(observer) };
}
