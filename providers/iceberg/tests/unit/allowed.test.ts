/** Which properties are shown with their values. */
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import { isAllowed, plainLocation, propertyShown, WITHHELD } from "../../src/allowed";

test("no name of a credential is among the documented ones", () => {
  const names = readFileSync(path.join(import.meta.dir, "../fixtures/secret-names.txt"), "utf8").split("\n");
  for (const name of names.filter((each) => each !== "")) {
    for (const of of ["table", "view", "namespace", "summary"] as const)
      expect([name, isAllowed(of, name)]).toEqual([name, false]);
  }
});

test("a documented name is shown, by its whole name or by its beginning", () => {
  expect(propertyShown("table", "write.format.default", "parquet")).toBe("parquet");
  expect(propertyShown("table", "write.parquet.bloom-filter-enabled.column.id", "true")).toBe("true");
  expect(propertyShown("summary", "operation", "append")).toBe("append");
  expect(propertyShown("namespace", "comment", "the shop")).toBe("the shop");
  // The beginning alone names nothing.
  expect(isAllowed("table", "write.parquet.bloom-filter-enabled.column.")).toBe(false);
});

test("any other name is withheld, those of an object's own included", () => {
  for (const name of ["constructor", "__proto__", "toString", "WRITE.FORMAT.DEFAULT", "password", ""]) {
    expect(propertyShown("table", name, "a")).toBe(WITHHELD);
  }
  expect(propertyShown("namespace", "write.format.default", "parquet")).toBe(WITHHELD);
});

test.each([
  ["s3://lake/shop", true],
  ["abfss://container@account.dfs.core.windows.net/shop", true],
  ["file:/tmp/lake/a@b", true],
  ["/plain/path", true],
  ["s3://key:secret@lake/shop", false],
  ["https://a@b:c@lake/shop", false],
  ["s3:/key:secret@lake/shop", false],
  ["https://lake/shop?sig=a", false],
  ["https://lake/shop#a", false],
  ["s3://lake/a\u0000b", false],
])("an address is shown where it holds no credential: %s", (text, shown) => {
  expect(plainLocation(text)).toBe(shown ? text : WITHHELD);
});

test.each(["jdbc:mysql://key:planted@host/lake", "s3://key:pla/nted@lake/x", "s3://key:planted"])(
  "%s has a password before its host",
  (text) => {
    expect(plainLocation(text)).toBe(WITHHELD);
  },
);

test.each(["http://[fd00::1]:9000/lake", "hdfs://name-node:8020/lake", "abfss://lake@account.example:443/a@b:c"])(
  "%s has none",
  (text) => {
    expect(plainLocation(text)).toBe(text);
  },
);

test("a value that is an address is held to the same", () => {
  expect(propertyShown("table", "write.data.path", "s3://lake/x")).toBe("s3://lake/x");
  expect(propertyShown("table", "write.data.path", " https://lake/x?sig=a")).toBe(WITHHELD);
  expect(propertyShown("table", "comment", "why? see #3")).toBe("why? see #3");
});
