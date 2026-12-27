/**
 * What a store takes of the server's memory, against the real @libredb/libredb kernel: the count of its records must be
 * the kernel's own, and a store that does not fit must be refused before the kernel builds it, since a heap that runs
 * out ends Studio's process and nothing can catch that. ./build.test.ts lets one run out, in a Node process of its own.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { type Database, doc, kv, nodeFileSystem, open, table } from "@libredb/libredb";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { LibreDBConnectionError } from "../../src/errors";
import { liveRecords, type ServerMemory, withinMemory } from "../../src/memory";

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

describe("liveRecords", () => {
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
    const reckoned = liveRecords(log, 1000);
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

  test("a file the server's memory does not hold twice is refused before a byte of it is read", () => {
    store(10);
    const size = fs.statSync(file).size;
    const inner = nodeFileSystem();
    let reads = 0;
    const counting = {
      ...inner,
      open(at: string) {
        const opened = inner.open(at);
        return {
          ...opened,
          read(offset: number, length: number) {
            reads += 1;
            return opened.read(offset, length);
          },
        };
      },
    };
    const refusal = refusalOf(() =>
      open({ path: file, fs: withinMemory(counting, { heap: UNBOUNDED, total: size * 4 - 2 }) }),
    );
    expect(refusal).toBe(
      `${file} is ${size} B, and LibreDB keeps the whole file in memory. That takes about ${size * 2} B, and this server has ${size * 2 - 1} B left for LibreDB files. The operator makes room by giving Studio ${size * 4} B of memory, in a container by its limit.`,
    );
    expect(reads).toBe(0);
  });

  test("the records count towards the server's memory too", () => {
    store(10);
    const size = fs.statSync(file).size;
    const room = (total: number) => withinMemory(nodeFileSystem(), { heap: UNBOUNDED, total: total * 2 });
    expect(refusalOf(() => open({ path: file, fs: room(size * 2 + 10 * 600 - 1) }))).toContain(
      "the whole file in memory",
    );
    open({ path: file, fs: room(size * 2 + 10 * 600) }).close();
  });

  test("a store that is open counts once in the server's memory, and twice only while it opens", () => {
    store(10);
    const need = fs.statSync(file).size + 10 * 600;
    const bounded = withinMemory(nodeFileSystem(), { heap: UNBOUNDED, total: 2 * (2 * need + fs.statSync(file).size) });
    const other = path.join(dir, "other.libredb");
    fs.copyFileSync(file, other);
    const first = open({ path: file, fs: bounded });
    const second = open({ path: other, fs: bounded });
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
