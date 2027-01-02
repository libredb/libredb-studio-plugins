/**
 * What tests/unit/bounds.test.ts runs in a process of its own: lengths that are stated and not sent, lists of more
 * names than are taken and answers that are far too long. It prints what each case came to and by how much the process
 * grew at its most, and ends itself where it grows past what every case may take together.
 */
import { lookup } from "node:dns";
import { readFileSync } from "node:fs";
import { CALL_BOUNDS, createClient, EDITOR_BOUNDS, type Reader } from "../../src/client";
import { readCommand } from "../../src/command";
import { readConnectionOptions } from "../../src/connection-options";
import { FrameReader } from "../../src/frames";
import { readLevel } from "../../src/level";
import type { Reading } from "../../src/pages";

const MIB = 1_048_576;
const MOST_MIB = 500;
const [name = "", port = ""] = process.argv.slice(2);

/** The most this process held, in bytes. On Linux `resourceUsage` counts what the parent held at the start as well. */
function most(): number {
  if (process.platform !== "linux") return process.resourceUsage().maxRSS * 1_024;
  const [, kibibytes = ""] = /^VmHWM:\s+(\d+) kB$/m.exec(readFileSync("/proc/self/status", "utf8")) ?? [];
  return Number(kibibytes) * 1_024;
}

setInterval(() => {
  if (process.memoryUsage.rss() < MOST_MIB * MIB) return;
  console.error("grew past its limit");
  process.exit(9);
}, 5).unref();

/**
 * The answers that are stated at once. Memory nobody wrote to is not resident, which is what is measured, but Windows
 * sets all of it aside: 1,000 answers of 32 MiB are more than it has, and fail whatever runs beside them too.
 */
const STATED = process.platform === "win32" ? 32 : 1_000;

const length = (bytes: number): Buffer => {
  const head = Buffer.alloc(4);
  head.writeInt32BE(bytes);
  return head;
};

/** A reader behind the first frame, whose bound is another. */
function greeted(): FrameReader {
  const reader = new FrameReader();
  for (const _ of reader.feed(Buffer.concat([length(37), Buffer.alloc(37)]))) continue;
  return reader;
}

const worded = (work: () => unknown): Promise<string> =>
  Promise.resolve()
    .then(work)
    .then(
      (value) => String(value),
      (error: Error) => error.message,
    );

const read = (work: (reader: Reader) => Promise<unknown>, bounds = CALL_BOUNDS): Promise<string> => {
  const options = readConnectionOptions({ connection: { host: "127.0.0.1", port: Number(port) } });
  const client = createClient(options, { lookup: () => lookup as never }, false);
  return worded(() => work(client.reader(new AbortController().signal, () => 20_000, bounds))).finally(() =>
    client.close(),
  );
};
const names = async (reader: Reader): Promise<number> =>
  (await reader.read({ name: "getChildren", path: "/" })).names.length;

const cases: Readonly<Record<string, () => Promise<string>>> = {
  stated: () =>
    worded(() => {
      const readers = Array.from({ length: STATED }, greeted);
      for (const reader of readers) {
        for (const _ of reader.feed(length(32 * MIB))) return "early";
        for (const _ of reader.feed(Buffer.alloc(100))) return "early";
      }
      return "open";
    }),
  tooLong: () => worded(() => [...greeted().feed(length(2_147_483_647))].length),
  /** Reads 1 MiB of each part, bare and between quotes. */
  command: async () => {
    const parts = [
      ";",
      "a ",
      "$",
      "`",
      "\n",
      "'",
      "a\n",
      "\\",
      '\\"',
      "\0",
      "#",
      "# \n",
      "\ud800",
      ">",
      '"',
      "\\\n",
      "-",
      "/",
      ":r,",
    ];
    for (const lead of ["", "set /a '", 'set /a "', "set /a ", "create /a x "]) {
      for (const part of parts) readCommand((lead + part.repeat(MIB / part.length)).slice(0, MIB));
    }
    return "read";
  },
  names: () => read(names),
  totals: () => read(async (reader) => [await names(reader), await names(reader), await names(reader)]),
  data: () => read((reader) => reader.read({ name: "getData", path: "/" })),
  /** Walks a level with its values and lets each part go, as the editor does. */
  level: () =>
    read(async (reader) => {
      const seen: unknown[] = [];
      let largest = 0;
      for (let next: Reading | undefined = readLevel("/", true); next !== undefined;) {
        // oxlint-disable-next-line no-await-in-loop -- a part follows the one before it.
        const part: Awaited<ReturnType<Reading>> = await next(reader, 5_000);
        seen.push(...part.rows.map(([child]) => child));
        largest = Math.max(largest, part.weight);
        ({ next } = part);
      }
      const inOrder = seen.every((child, at) => child === String(at).padStart(6, "0"));
      return `${seen.length} rows${inOrder ? "" : " out of order"}, ${Math.ceil(largest / MIB)} MiB in one part at most`;
    }, EDITOR_BOUNDS),
  state: () => read(async (reader) => JSON.stringify(await reader.state())),
};

const before = process.memoryUsage.rss();
const outcome = await (cases[name] as () => Promise<string>)();
const grew = Math.round((most() - before) / MIB);
// It ends by itself: an exit in the middle of a collection of this much memory can wait for ever on Node.js 24.
console.log(JSON.stringify({ outcome, grew }));
