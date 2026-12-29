/** The file as the library is given it, page by page, and that the library asks nothing else of it. */
import { describe, expect, test } from "bun:test";
import { appendFileSync, readFileSync, truncateSync, utimesSync, writeFileSync } from "node:fs";
import path from "node:path";
import MDBReader from "mdb-reader";
import type { FileSource } from "../../src/reader/source";
import { fixture, PASSWORD } from "../helpers/fixtures";
import { codeOf, withSource } from "../helpers/opened";
import { scratchFolder } from "../helpers/scratch";

const folder = scratchFolder("source");
const FILES = [
  "orders-2003.mdb",
  "odbc-link.accdb",
  "calculated.accdb",
  "extended-dates.accdb",
  "orders-2019.accdb",
  "password.mdb",
  "password.accdb",
  "access-97.mdb",
  "access-97-deleted.mdb",
  "access-97-moved.mdb",
];
const HAS: readonly PropertyKey[] = ["0", "20", "length", "slice", "copy"];

/** Every value of every table, as the library reads it from `file`. */
function valuesOf(file: Buffer): unknown {
  const reader = new MDBReader(file, { password: PASSWORD });
  return reader.getTableNames().map((name) => {
    const table = reader.getTable(name);
    // What the package leaves out needs more of the library than a read of rows.
    const columns = table.getColumns().filter(({ type, calculated }) => type !== "complex" && calculated !== true);
    return [name, table.rowCount, table.getData({ columns: columns.map((column) => column.name) })];
  });
}

test.each(FILES)("the library reads %s with these members and no other, as from the whole file", (name) => {
  withSource(fixture(name), (source) => {
    const watched = new Proxy(source, {
      get(target, member) {
        if (!HAS.includes(member)) throw new Error(`The library asked for ${String(member)}.`);
        const value = Reflect.get(target, member, target) as unknown;
        return typeof value === "function" ? value.bind(target) : value;
      },
      has: (_, member) => {
        throw new Error(`The library asked whether there is ${String(member)}.`);
      },
      set: (_, member) => {
        throw new Error(`The library wrote ${String(member)}.`);
      },
    });
    expect(valuesOf(watched as unknown as Buffer)).toEqual(valuesOf(readFileSync(fixture(name))));
  });
});

describe("a slice", () => {
  const file = path.join(folder, "bytes");
  const bytes = Buffer.from(Array.from({ length: 200_000 }, (_, at) => at % 251));
  writeFileSync(file, bytes);

  test("holds the bytes of the file wherever it lies, and ends with the file", () => {
    withSource(file, (source) => {
      for (const [start, end] of [
        [0, 4096],
        [65_536 - 10, 65_536 + 10],
        [131_072, 135_168],
        [4096, 8192],
        [199_990, 204_800],
        [200_000, 204_096],
        [300_000, 304_096],
      ] as const) {
        expect(source.slice(start, end).equals(bytes.subarray(start, end))).toBe(true);
      }
      expect(() => source.slice(0, 65_537)).toThrow("larger than a block");
    });
  });

  test("is the caller's own: what is changed in it is not in the next one", () => {
    withSource(file, (source) => {
      source.slice(0, 4096).fill(0xff);
      expect(source.slice(0, 4096).equals(bytes.subarray(0, 4096))).toBe(true);
    });
  });

  test("asks for the time before each page", () => {
    let asked = 0;
    withSource(
      file,
      (source) => {
        const start = asked;
        source.slice(0, 4096);
        source.slice(0, 4096);
        expect(asked - start).toBe(2);
      },
      () => (asked += 1),
    );
  });
});

describe("a file that is written to while it is read", () => {
  const written = (change: (file: string) => void, then: (source: FileSource) => void) => {
    const file = path.join(folder, "written");
    writeFileSync(file, Buffer.alloc(200_000));
    return withSource(file, (source) => {
      source.assertUnchanged();
      change(file);
      return codeOf(() => then(source));
    });
  };

  test("is told as changed: cut, longer, or of another time", () => {
    const check = (source: FileSource) => source.assertUnchanged();
    expect(written((file) => truncateSync(file, 100_000), check)).toEqual({ code: "changed" });
    expect(written((file) => appendFileSync(file, "x"), check)).toEqual({ code: "changed" });
    expect(written((file) => utimesSync(file, 1, 1), check)).toEqual({ code: "changed" });
  });

  test("is told as changed where a page is gone that was there", () => {
    const later = (source: FileSource) => source.slice(196_608, 200_000);
    expect(written((file) => truncateSync(file, 100_000), later)).toEqual({ code: "changed" });
  });
});
