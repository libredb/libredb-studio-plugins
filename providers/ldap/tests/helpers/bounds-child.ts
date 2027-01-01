/**
 * What tests/unit/bounds.test.ts runs in a process of its own: sizes that are stated and not sent, answers without an
 * end, entries of more values than are taken and texts that are made to be slow. It prints what each case came to and
 * by how much the process grew at its most, and ends itself where it grows past what every case may take together.
 */
import { lookup } from "node:dns";
import { readFileSync } from "node:fs";
import { createClient, type Reader } from "../../src/client";
import { readCommand } from "../../src/command";
import { readConnectionOptions } from "../../src/connection-options";
import { parseDn } from "../../src/dn";
import { LdapError } from "../../src/errors";
import { FrameReader } from "../../src/frames";
import { keyScanPage } from "../../src/key-scan";
import { createKeptLevel } from "../../src/level";
import { describeObjects } from "../../src/objects";
import { ldapProviderImpl } from "../../src/provider";
import { readRoot } from "../../src/root";
import { createSchemaHolder } from "../../src/schema";

const MIB = 1_048_576;
const MOST_MIB = 700;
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

const worded = (work: () => unknown): Promise<string> =>
  Promise.resolve()
    .then(work)
    .then(
      (value) => String(value),
      (error: Error) => error.message,
    );

const stating = (bytes: number): Buffer => {
  const head = Buffer.from("308400000000", "hex");
  head.writeUInt32BE(bytes, 2);
  return head;
};

const connection = { host: "127.0.0.1", port: Number(port), signIn: "anonymous" };
const time = { signal: new AbortController().signal, until: Date.now() + 25_000, late: "late" };

const read = (work: (reader: Reader) => Promise<unknown>): Promise<string> => {
  const client = createClient(readConnectionOptions({ connection }), { lookup: () => lookup as never });
  return worded(() => work(client.reader(time))).finally(() => client.close());
};

/** Runs the editor as the host does, and lets each part of the rows go. */
async function run(statement: string): Promise<string> {
  const { signal } = time;
  const context = {
    deadline: time.until,
    signal,
    env: { get: () => undefined },
    socketEgress: { lookup: () => lookup },
  };
  const provider = ldapProviderImpl();
  const { handle } = await provider.open({
    ...context,
    engine: "ldap",
    connectionId: "bounds",
    connection,
    egress: { blocksPrivateHosts: false, source: "default" },
    trust: { certificates: [] },
    policy: {},
  } as never);
  try {
    const answer = await provider.console?.execute?.(
      handle,
      { statement, page: { unlimited: true } } as never,
      context as never,
    );
    const [result] = answer?.results ?? [];
    if (result === undefined || !("next" in result)) return "no rows";
    let count = 0;
    for (let isDone = false; !isDone;) {
      // oxlint-disable-next-line no-await-in-loop -- a part follows the one before it.
      const { rows, done } = await result.next({ maxRows: 1_000, maxBytes: MIB, measure: () => 1_000 } as never);
      count += rows.length;
      isDone = done === true;
    }
    const end = await result.close();
    return `${count} rows. ${(end?.warnings ?? []).map(({ message }) => message).join(" ")}`;
  } finally {
    await provider.close(handle, context as never);
  }
}

const cases: Readonly<Record<string, () => Promise<string>>> = {
  stated: () =>
    worded(() => {
      for (const reader of Array.from({ length: 1_000 }, () => new FrameReader())) {
        for (const _ of reader.feed(stating(15 * MIB))) return "early";
        for (const _ of reader.feed(Buffer.alloc(100))) return "early";
      }
      return "open";
    }),
  tooLong: () => worded(() => [...new FrameReader().feed(stating(2_147_483_647))].length),
  /** Reads 64 KiB of each part, bare and behind what opens a filter, a name or a quotation. */
  texts: async () => {
    const parts = [
      "(",
      ")",
      "(&",
      "(!",
      "(a=b)",
      "*",
      "\\",
      "\\2",
      "'",
      '"',
      " ",
      "a ",
      "-b ",
      ",",
      "a=b,",
      "+",
      "#",
      "\0",
      "\ud800",
      "$",
      "@",
    ];
    for (const lead of [
      "",
      "ldapsearch ",
      "ldapsearch '",
      "ldapsearch '(cn=",
      "ldapsearch '(&",
      "ldapsearch -b '",
      'ldapsearch "',
    ]) {
      for (const part of parts) {
        const text = (lead + part.repeat(65_536 / part.length)).slice(0, 65_536);
        for (const reading of [readCommand, parseDn]) {
          // What is refused is refused in words, and nothing but these errors leaves.
          // oxlint-disable-next-line no-await-in-loop -- one after the other.
          const refusal = await worded(() => reading(text) && "read");
          if (refusal.includes("call stack")) return refusal;
        }
      }
    }
    return "read";
  },
  run: () => worded(() => run("ldapsearch -b dc=x")),
  level: () =>
    read(async (reader) => {
      const request = { pattern: "dc=x/", cursor: "0", count: 1_000, level: true } as const;
      const root = await readRoot(reader);
      const { keys, readOutcome } = await keyScanPage(reader, root, createKeptLevel(), request);
      return `${keys.length} keys. ${readOutcome?.endReason ?? ""}`;
    }),
  schema: () =>
    read(async (reader) => {
      const holder = createSchemaHolder({ schema: "cn=schema" } as never);
      const { details, truncated } = await describeObjects(holder, reader, "object_class");
      const columns = details.reduce((sum, detail) => sum + (detail.columns?.length ?? 0), 0);
      return `${details.length} classes, ${columns} columns. ${truncated?.reason ?? ""}`;
    }),
};

const before = process.memoryUsage.rss();
const started = Date.now();
const outcome = await (cases[name] as () => Promise<string>)();
const grew = Math.round((most() - before) / MIB);
if (!(Date.now() - started < 25_000)) throw new LdapError("timeout", "The case took too long.");
// It ends by itself: an exit in the middle of a collection of this much memory can wait for ever on Node.js 24.
console.log(JSON.stringify({ outcome, grew }));
