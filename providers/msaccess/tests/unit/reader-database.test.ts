/** The open of a file: its password, and the library's words turned into codes. */
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { failureOf, NOT_DECRYPTED, openDatabase, UNKNOWN_TYPE, WRONG_PASSWORD } from "../../src/reader/database";
import { changed, fixture, PASSWORD } from "../helpers/fixtures";
import { codeOf, withDatabase, withSource } from "../helpers/opened";
import { scratchFolder } from "../helpers/scratch";

const LIBRARY = path.dirname(Bun.resolveSync("mdb-reader/node", import.meta.dir));
const texts = readdirSync(LIBRARY, { recursive: true })
  .map(String)
  .filter((name) => name.endsWith(".js"))
  .map((name) => readFileSync(path.join(LIBRARY, name), "utf8"))
  .join("\n");

describe.each(["password.mdb", "password.accdb"])("%s", (name) => {
  const open = (password?: string) => () => withDatabase(fixture(name), (reader) => reader.getTableNames(), password);

  test("opens with its password alone", () => {
    expect(open(PASSWORD)()).toEqual(["Table1"]);
    expect(codeOf(open())).toEqual({ code: "password-missing" });
    for (const other of ["passwore", "Password", "password ", "p"]) {
      expect(codeOf(open(other))).toEqual({ code: "password-wrong" });
    }
  });
});

test.each(["orders-2003.mdb", "orders-2019.accdb", "access-97.mdb"])("%s has no password and takes none", (name) => {
  expect(codeOf(() => withDatabase(fixture(name), () => {}, PASSWORD))).toEqual({ code: "password-unneeded" });
});

describe("the library's words", () => {
  test("are still the ones the codes are read from", () => {
    for (const words of [WRONG_PASSWORD, UNKNOWN_TYPE, ...NOT_DECRYPTED]) {
      expect(texts).toMatch(new RegExp(`new Error\\(["'\`]${words}`));
    }
  });

  test("that name a form of encryption or say Unsupported are all known", () => {
    const thrown = [...texts.matchAll(/new Error\(["'`]((?:Unsupported|Unknown encryption|Not implemented)[^"'`$]*)/g)];
    // The version of the file is asked before a reader starts (files.ts).
    const unknown = thrown
      .map(([, words]) => words!)
      .filter((words) => words !== "Unsupported version ")
      .filter((words) => words !== UNKNOWN_TYPE && !NOT_DECRYPTED.some((start) => words.startsWith(start)));
    expect(unknown).toEqual([]);
    expect(thrown.length).toBeGreaterThan(4);
  });

  test("become a code, and any other becomes damage", () => {
    expect(failureOf(new Error(UNKNOWN_TYPE)).code).toBe("column-type");
    for (const other of [new RangeError("offset 5"), new Error("Page 9 does not exist"), "a text"]) {
      expect(failureOf(other).code).toBe("damaged");
    }
  });

  test("of a form of encryption it does not read end the open with that", () => {
    // The version of the encryption stands behind the length of its description, at 0x299 of the first page.
    const other = changed("password.accdb", "other-encryption", (bytes) => {
      bytes.writeUInt16LE(9, headerOf(bytes) + 2);
      return bytes;
    });
    expect(codeOf(() => withDatabase(other, () => {}, PASSWORD))).toEqual({ code: "encryption" });
  });
});

/** Where the description of the encryption begins. That part of the page is not masked. */
const headerOf = (bytes: Buffer): number => {
  const at = 0x299 + 2;
  expect(bytes.readUInt16LE(at)).toBe(4);
  return at;
};

test("a file that ends behind its first bytes, or holds zeros there, is damaged", () => {
  const folder = scratchFolder("database");
  for (const [name, bytes] of [
    ["none", Buffer.alloc(0)],
    ["few", Buffer.alloc(20)],
    ["zeros", Buffer.alloc(400_000)],
    ["head", readFileSync(fixture("orders-2019.accdb")).subarray(0, 4096)],
  ] as const) {
    const file = path.join(folder, name);
    writeFileSync(file, bytes);
    expect(codeOf(() => withSource(file, (source) => openDatabase(source, undefined)))).toEqual({ code: "damaged" });
  }
});
