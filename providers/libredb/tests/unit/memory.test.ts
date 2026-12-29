/**
 * What a store takes of the server's memory, against the real @libredb/libredb kernel: the count of its records must be
 * the kernel's own, and a store that does not fit must be refused before the kernel builds it, since a heap that runs
 * out ends Studio's process and nothing can catch that. ./build.test.ts lets one run out, in a Node process of its own.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { type Database, doc, type FileSystem, kv, nodeFileSystem, open, table } from "@libredb/libredb";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { LibreDBConnectionError } from "../../src/errors";
import { needOf, type ServerMemory, withinMemory } from "../../src/memory";

let dir: string;
let file: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "libredb-memory-"));
  file = path.join(dir, "store.libredb");
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

const UNBOUNDED = Number.MAX_SAFE_INTEGER;

/** Half of `heap` holds that many records at 600 bytes each. */
const roomFor = (records: number): ServerMemory => ({ heap: records * 1200, total: UNBOUNDED });

/** Every record the kernel holds, the lenses' own among them. */
function recordsOf(db: Database): number {
  return db.transact((tx) => [...tx.getRange(new Uint8Array(), Uint8Array.of(0xff))].length);
}

/** A store of `records` short records, written in one commit. */
function store(records: number, at = file): void {
  const db = open({ path: at });
  db.transact((tx) => {
    for (let i = 0; i < records; i += 1) tx.set(Buffer.from(`k${i}`), Buffer.from("v"));
  });
  db.close();
}

/** What a walk of `log` answers, and the length of every read it made. */
function walked(log: Uint8Array, records = UNBOUNDED, outside = UNBOUNDED) {
  const reads: number[] = [];
  const read = (offset: number, length: number): Uint8Array => {
    reads.push(length);
    return log.subarray(offset, offset + length);
  };
  return { ...needOf({ size: () => log.length, read }, { records, outside }), reads };
}

const liveRecords = (log: Uint8Array, enough: number): number => walked(log, enough).records;

const MIB = 2 ** 20;

describe("needOf", () => {
  test("counts what the kernel holds after every lens wrote, overwrote and deleted", () => {
    const db = open({ path: file });
    const people = table(db, "people", { primaryKey: "id", columns: { id: "string", name: "string" } });
    for (const id of ["1", "2", "3"]) people.insert({ id, name: "Ada" });
    doc(db, "notes").put("n1", { text: "a" });
    doc(db, "notes").put("n1", { text: "b" });
    // Keys of 63, 64 and 65 bytes and longer, alike to their last character: from 64 on the count keeps a digest.
    const long = [63, 64, 65, 5000].flatMap((length) => ["a", "b"].map((last) => last.padStart(length, "k")));
    for (const key of ["gone", ...long]) kv(db).set(key, "x");
    for (const key of ["gone", "never there", ...long.slice(0, 5)]) kv(db).delete(key);
    for (const key of ["a", "b", "\u00e9\u{10348}", "a", ...long]) kv(db).set(key, "x".repeat(300));
    const held = recordsOf(db);
    db.close();
    expect(liveRecords(fs.readFileSync(file), UNBOUNDED)).toBe(held);
  });

  test("answers the most that is live at one time, which is what the kernel has to hold", () => {
    const db = open({ path: file });
    for (let i = 0; i < 5; i += 1) kv(db).set(`k${i}`, "v");
    for (let i = 0; i < 5; i += 1) kv(db).delete(`k${i}`);
    kv(db).set("last", "v");
    expect(recordsOf(db)).toBe(1);
    db.close();
    expect(liveRecords(fs.readFileSync(file), UNBOUNDED)).toBe(5);
  });

  test("a key written over and over is one record", () => {
    const db = open({ path: file });
    for (let i = 0; i < 50; i += 1) kv(db).set("counter", String(i));
    db.close();
    expect(liveRecords(fs.readFileSync(file), UNBOUNDED)).toBe(1);
  });

  test("counts no further than it is asked to, and reckons the rest from the part it read", () => {
    store(5000);
    const log = fs.readFileSync(file);
    const reckoned = liveRecords(log, 999);
    expect(reckoned).toBeGreaterThan(4500);
    expect(reckoned).toBeLessThan(5500);
    expect(liveRecords(log, 5000)).toBe(5000);
  });

  test("counts a file of LibreDB 0.1 too, which has no header and one checksum less in front of each commit", () => {
    const db = open({ path: file });
    for (const key of ["a", "b", "c", "a"]) kv(db).set(key, "v");
    db.close();
    const bytes = fs.readFileSync(file);
    const parts: Buffer[] = [];
    for (let commit = 8; commit < bytes.length;) {
      const end = commit + 12 + bytes.readUInt32BE(commit);
      parts.push(bytes.subarray(commit, commit + 4), bytes.subarray(commit + 8, end));
      commit = end;
    }
    fs.writeFileSync(file, Buffer.concat(parts));
    const old = open({ path: file });
    expect(recordsOf(old)).toBe(3);
    old.close();
    expect(liveRecords(fs.readFileSync(file), UNBOUNDED)).toBe(3);
  });

  test("a commit that a crash cut short holds nothing", () => {
    store(3);
    const whole = fs.readFileSync(file);
    const db = open({ path: file });
    kv(db).set("later", "v");
    db.close();
    const cut = fs.readFileSync(file).subarray(0, whole.length + 20);
    expect(liveRecords(cut, UNBOUNDED)).toBe(3);
  });

  test("reads a log of any length in pieces of 4 MiB, and steps over the values", () => {
    const db = open({ path: file });
    // Commits that end anywhere in a piece, a value longer than a piece, and a key that is.
    for (let i = 0; i < 90; i += 1) {
      db.transact((tx) => {
        for (let j = 0; j < 7; j += 1) tx.set(Buffer.from(`k${(i * 7 + j) % 500}`), Buffer.alloc(9_973 + i));
      });
    }
    db.transact((tx) => tx.set(Buffer.from("long"), Buffer.alloc(9 * MIB)));
    db.transact((tx) => tx.set(Buffer.alloc(5 * MIB, "k"), Buffer.from("v")));
    const held = recordsOf(db);
    db.close();
    const { records, commit, reads } = walked(fs.readFileSync(file));
    expect(records).toBe(held);
    expect(commit).toBe(9 * MIB + 13);
    expect(Math.max(...reads)).toBe(4 * MIB); // the long key too
    expect(reads.length).toBeLessThan(10);
  });

  test("reckons a key and a value of more than 64 bytes outside the heap, with what V8 adds, and as long as it is live", () => {
    const db = open({ path: file });
    const outside = () => walked(fs.readFileSync(file)).outside;
    kv(db).set("k".repeat(64), "v".repeat(64));
    expect(outside()).toBe(0);
    kv(db).set("k".repeat(65), "v".repeat(100));
    expect(outside()).toBe(65 + 200 + 100 + 200);
    kv(db).set("k".repeat(65), "v");
    kv(db).set("other", "v".repeat(300));
    expect(outside()).toBe(65 + 200 + 300 + 200);
    db.close();
  });

  test("a commit whose bytes a crash garbled counts no value longer than itself, and the store opens as the kernel opens it", () => {
    store(3);
    const db = open({ path: file });
    kv(db).set("later", "v");
    db.close();
    const log = fs.readFileSync(file);
    log.writeUInt32BE(0xfffffff0, log.length - 5); // the length in front of the last value, "v"
    fs.writeFileSync(file, log);
    expect(walked(log)).toMatchObject({ records: 3, outside: 0 });
    const reopened = open({ path: file, fs: withinMemory(nodeFileSystem(), { heap: 2 ** 30, total: 2 ** 30 }) });
    expect(recordsOf(reopened)).toBe(3);
    reopened.close();
  });

  test("a file of zeros is no store of LibreDB 0.1, and is not walked to its end", () => {
    const { records, reads } = walked(new Uint8Array(20 * MIB));
    expect(records).toBe(0);
    expect(reads).toEqual([4 * MIB]);
  });

  test("ends on any bytes, and on what is no LibreDB file counts nothing", () => {
    expect(liveRecords(new Uint8Array(), UNBOUNDED)).toBe(0);
    expect(liveRecords(Buffer.from("PK\u0003\u0004 a file of another kind"), UNBOUNDED)).toBe(0);
    store(200);
    const bytes = fs.readFileSync(file);
    // Damage at every place in turn: the count may be off, for the kernel then refuses the file, but it ends.
    for (let at = 0; at < bytes.length; at += 7) {
      const damaged = Buffer.from(bytes);
      damaged[at] = (damaged[at] as number) ^ 0xff;
      expect(liveRecords(damaged, UNBOUNDED)).toBeLessThanOrEqual(200 * 2);
    }
  });
});

/** The key-value log header, and one commit of `length` bytes that sets a key of `keyLength` bytes. */
function commitOfKey(length: number, keyLength: number): Buffer {
  const head = Buffer.alloc(25);
  head.write("LRDB", 0, "latin1");
  head.writeUInt32BE(length, 8);
  head[20] = 1;
  head.writeUInt32BE(keyLength, 21);
  return head;
}

describe("a long key", () => {
  test("is never read in one piece, for the read alone could end the process", () => {
    const size = 600 * MIB;
    const head = commitOfKey(size - 20, size - 40);
    const file = {
      size: () => size,
      read(offset: number, length: number): Uint8Array {
        if (length > 4 * MIB) throw new Error(`asked for ${length} bytes in one piece`);
        const piece = Buffer.alloc(length);
        if (offset < head.length) head.copy(piece, 0, offset);
        return piece;
      },
    };
    const need = needOf(file, { records: UNBOUNDED, outside: 100 * MIB });
    expect(need.records).toBe(2); // one, and the part of another that the 15 bytes behind the key could hold
    expect(need.outside).toBeGreaterThanOrEqual(size - 40 + 200);
    expect(need.outside).toBeLessThan(size + 1000);
    expect(need.share).toBeLessThan(1);
  });

  test("counts with what is live before it", () => {
    const db = open({ path: file });
    kv(db).set("before", "v".repeat(1000));
    kv(db).set("k".repeat(5000), "v");
    db.close();
    const log = fs.readFileSync(file);
    expect(walked(log, UNBOUNDED, 5200 + 1200)).toMatchObject({ records: 2, outside: 6400, share: 1 });
    const refused = walked(log, UNBOUNDED, 5199);
    expect(refused.outside).toBeGreaterThanOrEqual(6400);
    expect(refused.outside).toBeLessThan(6500);
  });

  test("is told from another by every byte of it, and is the same one when it is written again or deleted", () => {
    const db = open({ path: file });
    const key = (last: string) => Buffer.from(last.padStart(9 * MIB, "k"));
    const outside = () => walked(fs.readFileSync(file)).outside;
    db.transact((tx) => tx.set(key("a"), Buffer.from("v")));
    db.transact((tx) => tx.set(key("a"), Buffer.from("w")));
    expect(outside()).toBe(9 * MIB + 200);
    db.transact((tx) => tx.delete(key("a")));
    db.transact((tx) => tx.set(key("a"), Buffer.from("v")));
    expect(outside()).toBe(9 * MIB + 200);
    db.transact((tx) => tx.set(key("b"), Buffer.from("v")));
    expect(outside()).toBe(2 * (9 * MIB + 200));
    db.close();
  });
});

describe("withinMemory", () => {
  const refusalOf = (run: () => unknown): string => {
    try {
      run();
    } catch (error) {
      expect(error).toBeInstanceOf(LibreDBConnectionError);
      return (error as Error).message;
    }
    throw new Error("nothing was refused");
  };

  test("a store that fits opens, reads and writes as through the file system itself", () => {
    store(100);
    const db = open({ path: file, fs: withinMemory(nodeFileSystem(), roomFor(100)) });
    expect(recordsOf(db)).toBe(100);
    kv(db).set("k100", "v");
    db.close();
    const again = open({ path: file });
    expect(kv(again).get("k100")).toBe("v");
    again.close();
  });

  test("one record too many is refused with what it needs and what is left, and the file stays as it was, unlocked", () => {
    store(1001);
    const before = fs.readFileSync(file);
    const refusal = refusalOf(() => open({ path: file, fs: withinMemory(nodeFileSystem(), roomFor(1000)) }));
    expect(refusal).toBe(
      `${file} holds about 1,001 records, and LibreDB keeps every one of them in memory. That takes about 586.52 KB, and this server has 585.94 KB left for LibreDB files. The operator makes room by starting Studio with --max-old-space-size=2 in NODE_OPTIONS.`,
    );
    expect(fs.readdirSync(dir)).toEqual(["store.libredb"]);
    expect(fs.readFileSync(file)).toEqual(before);
  });

  /** What a store of `n` short records takes while it opens: its heap, its log in the kernel's two pieces, and its values. */
  const opening = (n: number, size: number): number => n * 600 + 3 * size;

  test("a store the server's memory does not hold is refused with what it needs, and its file is closed", () => {
    store(10);
    const size = fs.statSync(file).size;
    const need = opening(10, size);
    let held = 0;
    const inner = nodeFileSystem();
    const counting = {
      ...inner,
      open(at: string) {
        const opened = inner.open(at);
        held += 1;
        return {
          ...opened,
          close() {
            held -= 1;
            opened.close();
          },
        };
      },
    };
    const room = (total: number) => withinMemory(counting, { heap: UNBOUNDED, total: total * 2 });
    expect(refusalOf(() => open({ path: file, fs: room(need - 1) }))).toBe(
      `${file} holds about 10 records, and LibreDB keeps every one of them in memory. That takes about 6.27 KB, and this server has 6.27 KB left for LibreDB files. The operator makes room by giving Studio 12.54 KB of memory, in a container by its limit.`,
    );
    expect(held).toBe(0);
    expect(fs.readdirSync(dir)).toEqual(["store.libredb"]);
    open({ path: file, fs: room(need) }).close();
    expect(held).toBe(0);
  });

  test("a log is taken by what is live in it, and by no more than 128 MB of what is not", () => {
    // One value of 1 MiB, written again and again: the walk needs no checksum, so the log is made as it is read.
    const db = open({ path: file });
    kv(db).set("counter", "v".repeat(MIB));
    db.close();
    const commit = fs.readFileSync(file).subarray(8);
    const logOf = (commits: number): FileSystem => ({
      open: () => ({
        ...nodeFileSystem().open(file),
        size: () => 8 + commits * commit.length,
        read(offset, length) {
          const out = Buffer.alloc(length, "LRDB\0\0\0\0");
          for (let at = Math.max(0, 8 - offset); at < length;) {
            at += commit.copy(out, at, (offset + at - 8) % commit.length);
          }
          return out;
        },
      }),
    });
    const kept = 600 + MIB + 200;
    for (const [commits, uncollected] of [
      [40, 8 + 40 * commit.length - MIB - 200],
      [300, 128 * MIB],
    ] as const) {
      const need = kept + 8 * MIB + uncollected;
      const room = (left: number) => withinMemory(logOf(commits), { heap: UNBOUNDED, total: left * 2 });
      expect(refusalOf(() => room(need - 1).open(file))).toContain("holds about 1 records");
      room(need).open(file).close();
    }
  });

  test("a commit longer than 4 MiB counts whole while the store opens, since the kernel reads it whole", () => {
    const db = open({ path: file });
    kv(db).set("long", "v".repeat(9 * MIB));
    db.close();
    const size = fs.statSync(file).size;
    const outside = 9 * MIB + 200;
    const need = 600 + outside + 4 * MIB + (9 * MIB + 13) + Math.max(0, size - outside);
    const room = (left: number) => withinMemory(nodeFileSystem(), { heap: UNBOUNDED, total: left * 2 });
    expect(refusalOf(() => open({ path: file, fs: room(need - 1) }))).toContain("left for LibreDB files");
    open({ path: file, fs: room(need) }).close();
  });

  test("a store that is open counts what it keeps, and while it opens what the kernel reads too", () => {
    store(10);
    const size = fs.statSync(file).size;
    const other = path.join(dir, "other.libredb");
    fs.copyFileSync(file, other);
    const room = (total: number) => withinMemory(nodeFileSystem(), { heap: UNBOUNDED, total: total * 2 });
    const first = open({ path: file, fs: room(10 * 600 + opening(10, size)) });
    expect(refusalOf(() => open({ path: other, fs: room(10 * 600 + opening(10, size) - 1) }))).toContain("10 records");
    const second = open({ path: other, fs: room(10 * 600 + opening(10, size)) });
    first.close();
    second.close();
  });

  test("the stores that are open count together, and one that closes gives its share back", () => {
    const other = path.join(dir, "other.libredb");
    store(60);
    store(60, other);
    const bounded = withinMemory(nodeFileSystem(), roomFor(100));
    const first = open({ path: file, fs: bounded });
    expect(refusalOf(() => open({ path: other, fs: bounded }))).toContain("has 23.44 KB left for LibreDB files");
    first.close();
    open({ path: other, fs: bounded }).close();
    // Neither the refusal nor a second close may have given back what was never taken.
    const again = open({ path: file, fs: bounded });
    expect(refusalOf(() => open({ path: other, fs: bounded }))).toContain("has 23.44 KB left for LibreDB files");
    again.close();
  });

  test("the heap it advises holds the stores that are open too", () => {
    const other = path.join(dir, "other.libredb");
    store(2000);
    store(2000, other);
    const bounded = withinMemory(nodeFileSystem(), roomFor(3000));
    const first = open({ path: file, fs: bounded });
    // 4,000 records at 600 bytes are 2.29 MiB, and half of the heap is Studio's.
    const refusal = refusalOf(() => open({ path: other, fs: bounded }));
    first.close();
    expect(Number(/--max-old-space-size=(\d+)/.exec(refusal)?.[1])).toBeGreaterThanOrEqual(5);
  });

  test("a refusal reckoned from a part of the file says from how much of it, and that less may be enough", () => {
    // 100 records written 50 times: the count passes 90 in the first round and takes the rest for new records.
    const db = open({ path: file });
    for (let round = 0; round < 50; round += 1) {
      db.transact((tx) => {
        for (let i = 100; i < 200; i += 1) tx.set(Buffer.from(`k${i}`), Buffer.from("v"));
      });
    }
    db.close();
    const refusalWith = (records: number) =>
      refusalOf(() => open({ path: file, fs: withinMemory(nodeFileSystem(), roomFor(records)) }));
    expect(refusalWith(90)).toEndWith(
      " in NODE_OPTIONS. That is reckoned from the first 1% of the file; where the rest writes the same records again, less is enough.",
    );
    expect(refusalWith(10)).toEndWith(
      " That is reckoned from less than 1% of the file; where the rest writes the same records again, less is enough.",
    );
    open({ path: file, fs: withinMemory(nodeFileSystem(), roomFor(100)) }).close();
    // The server's memory instead of the heap: the 11th value of 1,000 bytes is too much for 12,000, at 10.99% of the file.
    const values = path.join(dir, "values.libredb");
    const other = open({ path: values });
    for (let i = 0; i < 100; i += 1) kv(other).set(`k${i}`, "v".repeat(1000));
    other.close();
    const refusal = refusalOf(() =>
      open({ path: values, fs: withinMemory(nodeFileSystem(), { heap: UNBOUNDED, total: 24_000 }) }),
    );
    expect(refusal).toEndWith(
      " in a container by its limit. That is reckoned from the first 10% of the file; where the rest writes the same records again, less is enough.",
    );
  });

  test("a file the kernel refuses keeps the kernel's own words and takes no share", () => {
    fs.writeFileSync(file, "no database");
    const bounded = withinMemory(nodeFileSystem(), roomFor(1));
    expect(() => open({ path: file, fs: bounded })).toThrow(/not a libredb database/);
    const other = path.join(dir, "other.libredb");
    store(1, other);
    open({ path: other, fs: bounded }).close();
  });

  test("where nothing else is said, it goes by the machine's memory", () => {
    store(1);
    const machine = spyOn(os, "totalmem").mockReturnValue(100);
    try {
      expect(refusalOf(() => open({ path: file, fs: withinMemory(nodeFileSystem()) }))).toContain("50 B left");
    } finally {
      machine.mockRestore();
    }
    open({ path: file, fs: withinMemory(nodeFileSystem()) }).close();
  });
});
