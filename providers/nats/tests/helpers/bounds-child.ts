/**
 * What tests/unit/bounds.test.ts runs in a process of its own: lengths that are stated and not sent, and bodies that
 * are far longer than what is kept of them. It prints what each case came to and by how much the process grew at its
 * most, and ends itself where it grows past what every case may take together.
 */
import { lookup } from "node:dns";
import { createClient } from "../../src/client";
import { readConnectionOptions } from "../../src/connection-options";
import { type Keep, Parser } from "../../src/parser";

const MIB = 1_048_576;
const MOST_MIB = 400;
const CHUNK = Buffer.alloc(65_536, "a");
const [name = "", port = ""] = process.argv.slice(2);
const NOTHING: Keep = { header: false, body: 0 };

const watch = setInterval(() => {
  if (process.memoryUsage.rss() < MOST_MIB * MIB) return;
  console.error("grew past its limit");
  process.exit(9);
}, 5);

/** Feeds `head` and then `count` chunks, and answers what became of it. */
async function fed(head: string, count: number, keep: Keep): Promise<string> {
  const parser = new Parser(() => keep);
  try {
    for (const frame of parser.feed(Buffer.from(head))) if (frame.kind === "message") return "early";
    for (let sent = 0; sent < count; sent += 1) {
      for (const frame of parser.feed(CHUNK)) if (frame.kind === "message") return "early";
      // oxlint-disable-next-line no-await-in-loop -- lets the watch over the memory run.
      if (sent % 64 === 0) await new Promise(setImmediate);
    }
    for (const frame of parser.feed(Buffer.from("\r\n"))) {
      if (frame.kind === "message") return `${frame.size} ${frame.body.length} ${frame.tail.length}`;
    }
    return "open";
  } catch (error) {
    return (error as Error).message;
  }
}

/** Closes the client a case opened. */
let close = (): void => undefined;

function reader() {
  const connection = { host: "127.0.0.1", port: Number(port) };
  const client = createClient(readConnectionOptions({ connection }), {
    lookup: () => lookup as never,
  });
  close = () => client.close();
  return client.reader("editor", new AbortController().signal, () => 20_000);
}

const worded = (work: Promise<unknown>): Promise<string> =>
  work.then(
    (value) => JSON.stringify(value),
    (error: Error) => error.message,
  );

const cases: Readonly<Record<string, () => Promise<string>>> = {
  line: () => fed("INFO ", 16_384, NOTHING),
  header: () => fed(`HMSG a 1 ${100 * MIB} ${100 * MIB}\r\n`, 1_600, { header: true, body: 0 }),
  body: () => fed(`MSG a 1 ${200 * MIB}\r\n`, 3_200, { header: true, body: 200 * MIB }),
  dropped: () => fed(`MSG a 1 ${128 * MIB}\r\n`, 2_048, NOTHING),
  head: () => fed(`MSG a 1 ${128 * MIB}\r\n`, 2_048, { header: true, body: 262_144 }),
  async stated() {
    const parsers: Parser[] = [];
    for (let at = 0; at < 1_000; at += 1) {
      const parser = new Parser(() => ({ header: true, body: 32 * MIB }));
      for (const _ of parser.feed(Buffer.from(`MSG a 1 ${32 * MIB}\r\nab`))) return "early";
      parsers.push(parser);
      // Lets the watch over the memory run between a few of them, so that a fault here ends at its limit.
      // oxlint-disable-next-line no-await-in-loop -- as above.
      if (at % 4 === 0) await new Promise((resolve) => setTimeout(resolve, 1));
    }
    return parsers.every(({ idle }) => !idle) ? "open" : "idle";
  },
  json: () => worded(reader().json({ name: "account" })),
  message: async () => {
    const message = await reader().message({ name: "message", stream: "S", last: "a" });
    return `${message?.size} ${message?.value.length} ${message?.time}`;
  },
  call: async () => {
    const { message } = reader();
    const ask = () => message({ name: "message", stream: "S", last: "a" });
    return `${(await ask())?.size} ${(await ask())?.size} ${await worded(ask())}`;
  },
  batch: () => worded(reader().batch({ name: "batch", stream: "S", seq: BigInt(1), batch: 500, filter: ">" })),
};

const before = process.memoryUsage.rss();
const outcome = await (cases[name] as () => Promise<string>)();
const grew = Math.round((process.resourceUsage().maxRSS * 1_024 - before) / MIB);
console.log(JSON.stringify({ outcome, grew }));
// Ends by itself: with this much memory just let go, `process.exit` of Node.js 24.24.0 waited for ever now and then.
close();
clearInterval(watch);
