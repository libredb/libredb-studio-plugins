/** The two fields of a connection: the file is the one Studio admitted, and no refusal repeats a value. */
import { expect, test } from "bun:test";
import { readConnectionOptions } from "../../src/connection-options";

const options = (admittedFile: string | undefined, connection: Readonly<Record<string, string>> = {}) =>
  readConnectionOptions({ connection, ...(admittedFile === undefined ? {} : { admittedFile }) } as never);

test("the file is the admitted one, whatever the field holds", () => {
  expect(options("/data/a.accdb", { database: "/other.accdb" })).toEqual({
    path: "/data/a.accdb",
    password: undefined,
  });
  expect(options("/data/a.accdb", { password: "" }).password).toBeUndefined();
  expect(options("/data/a.accdb", { password: "x".repeat(255) }).password).toHaveLength(255);
});

test("a connection without a file, in memory or with a password too long is refused", () => {
  expect(() => options(undefined, { database: "/typed.accdb" })).toThrow(
    "Studio admitted no file for this connection.",
  );
  expect(() => options("")).toThrow("Studio admitted no file");
  for (const each of [options.bind(null, ":memory:"), options.bind(null, undefined, { database: ":memory:" })]) {
    expect(each).toThrow("A Microsoft Access connection opens a file.");
  }
  expect(() => options("/data/a.accdb", { password: "x".repeat(256) })).toThrow("at most 255 characters");
});
