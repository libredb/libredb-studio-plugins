/** A broker and an open connection to it for each test, both ended behind it: the connection first. */
import { afterEach } from "bun:test";
import { type Broker, type BrokerOptions, startBroker } from "./broker";
import { type Opened, opened, type Opening } from "./served";

const ends: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const end of ends.splice(0).toReversed()) {
    // oxlint-disable-next-line no-await-in-loop -- a connection is closed before its broker.
    await end();
  }
});

export async function connected(
  script?: BrokerOptions["script"],
  options: BrokerOptions = {},
  opening: Opening = {},
): Promise<{ broker: Broker; on: Opened }> {
  const broker = await startBroker({ ...options, ...(script === undefined ? {} : { script }) });
  ends.push(() => broker.stop());
  const made = await opened(broker.port, opening);
  let closing: Promise<void> | undefined;
  const on = { ...made, close: () => (closing ??= made.close()) };
  ends.push(() => on.close());
  broker.requests.length = 0;
  return { broker, on };
}

/** What the connections that run statements were asked for, but for their end: the first connection is the catalog's. */
export const sentTo = (broker: Broker, from = 2): string[] =>
  broker.requests
    .filter(({ session, fn }) => session >= from && fn !== 31)
    .map(({ fn, args }) => {
      if (fn === 1) return args[0]?.[0] === 1 ? "commit" : "rollback";
      return NAMES[fn] ?? String(fn);
    });

const NAMES: Readonly<Record<number, string>> = {
  2: "prepare",
  3: "execute",
  6: "close",
  8: "fetch",
  15: "version",
  37: "lob",
};

/** Settles once `holds` answers true. */
export async function until(holds: () => boolean): Promise<void> {
  const started = performance.now();
  while (!holds()) {
    if (performance.now() - started > 4_000) throw new Error("it never came to that");
    // oxlint-disable-next-line no-await-in-loop -- one look follows another.
    await Bun.sleep(1);
  }
}
