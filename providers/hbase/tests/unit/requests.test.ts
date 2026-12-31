import { describe, expect, test } from "bun:test";
import { fits, HBASE_REQUESTS, type HBaseRequest, type ScanRequest, targetOf, writesOf } from "../../src/requests";

const written = (request: HBaseRequest): string => {
  const { method, path, params } = targetOf(request);
  return `${method} ${path}${params.size === 0 ? "" : `?${params}`}`;
};
const b = (value: string) => Buffer.from(value, "latin1");
/** The bytes in hexadecimal whose base64url is `word`. */
const b64 = (word: string): string => Buffer.from(word, "base64url").toString("hex");
const SCAN: ScanRequest = { name: "scan", table: "shop:orders", limit: 5, batchSize: 7 };

test("the table holds these requests and no other", () => {
  const every: Readonly<Record<string, readonly [HBaseRequest, string]>> = {
    version: [{ name: "version" }, "GET /version"],
    cluster: [{ name: "cluster" }, "GET /version/cluster"],
    status: [{ name: "status" }, "GET /status/cluster"],
    namespaces: [{ name: "namespaces" }, "GET /namespaces"],
    tables: [{ name: "tables", namespace: "shop" }, "GET /namespaces/shop/tables"],
    schema: [{ name: "schema", table: "shop:orders" }, "GET /shop%3Aorders/schema"],
    regions: [{ name: "regions", table: "orders" }, "GET /default%3Aorders/regions"],
    scan: [SCAN, "GET /shop%3Aorders/*?limit=5&batchsize=7"],
    put: [
      { name: "put", table: "t", row: b("r"), column: b("d:q"), value: b("v"), timestamp: undefined },
      "POST /default%3At/cg?e=b64url",
    ],
    delete: [{ name: "delete", table: "t", row: b("r"), column: undefined }, "DELETE /default%3At/cg?e=b64url"],
  };
  expect(Object.keys(HBASE_REQUESTS)).toEqual(Object.keys(every));
  for (const [request, target] of Object.values(every)) {
    expect(written(request)).toBe(target);
    expect(writesOf(request)).toBe(request.name === "put" || request.name === "delete");
  }
  expect(() => targetOf({ name: "constructor" } as never)).toThrow("no such request");
});

test("a table stands in an address with its namespace, also where its name is a place of the server", () => {
  for (const table of ["version", "namespaces", "status", "orders"]) {
    const requests: readonly HBaseRequest[] = [
      { name: "schema", table },
      { name: "regions", table },
      { ...SCAN, table },
      { name: "put", table, row: b("r"), column: b("d:q"), value: b("v"), timestamp: undefined },
      { name: "delete", table, row: b("r"), column: undefined },
    ];
    for (const request of requests) expect(targetOf(request).path).toStartWith(`/default%3A${table}/`);
  }
});

test("a scan is bounded, and its members stand in its address", () => {
  for (const wrong of [{ limit: 0 }, { batchSize: 0 }, { limit: undefined }, { batchSize: Number.NaN }]) {
    expect(() => targetOf({ ...SCAN, ...wrong } as never)).toThrow("bounded");
  }
  const full = targetOf({
    ...SCAN,
    versions: 3,
    time: ["1", "9223372036854775807"],
    families: ["d", "e"],
    startRow: "a&b c",
    endRow: "é+%",
    filter: b("\xff\xfb'"),
  });
  expect(full.path).toBe("/shop%3Aorders/*");
  expect([...full.params]).toEqual([
    ["limit", "5"],
    ["batchsize", "7"],
    ["maxversions", "3"],
    ["starttime", "1"],
    ["endtime", "9223372036854775807"],
    ["column", "d"],
    ["column", "e"],
    ["startrow", "a&b c"],
    ["endrow", "é+%"],
    ["filter_b64", "__sn"],
  ]);
  expect(full.params.toString()).toContain("startrow=a%26b+c&endrow=%C3%A9%2B%25");
});

describe("a write", () => {
  test("of a row whose address would be another place of the server has its first letter escaped", () => {
    const at = (hex: string, table = "t") =>
      written({ name: "delete", table, row: Buffer.from(hex, "hex"), column: undefined });
    const ofRow = (address: string) => `DELETE /default%3At/${address}?e=b64url`;
    const regions = b64("regions");
    expect(regions).toBe("ade822a27b");
    expect(at(regions)).toBe(ofRow("%72egions"));
    expect(at(b64("multiget"))).toBe(ofRow("%6dultiget"));
    // The server takes every address that begins with this word.
    expect(at(b64("multigetAAAA"))).toBe(ofRow("%6dultigetAAAA"));
    expect(at(b64("regionsA"))).toBe(ofRow("regionsA"));
    expect(at(b64("Regions8"))).toBe(ofRow("Regions8"));
    const put = { name: "put", table: "t", column: b("d:q"), value: b("v"), timestamp: undefined } as const;
    expect(written({ ...put, row: Buffer.from(regions, "hex") })).toStartWith("POST /default%3At/%72egions?");
    // No row has one of the server's other words as its address.
    for (const word of ["exists", "scanner", "schema"]) {
      expect(Buffer.from(word, "base64url").toString("base64url")).not.toBe(word);
    }
  });
  test("names its row and column by their exact bytes", () => {
    for (const key of [
      "\0",
      "\xff",
      "/",
      "*",
      ",",
      "%",
      "?",
      "a/b",
      "a,b",
      "a*",
      "..",
      ".",
      " ",
      "\xfb\xff\xfe",
      "#",
    ]) {
      const put = targetOf({
        name: "put",
        table: "t",
        row: b(key),
        column: b(`d:${key}`),
        value: b(key),
        timestamp: undefined,
      });
      const [, , segment = "", ...none] = put.path.split("/");
      expect(none).toEqual([]);
      expect(segment).toMatch(/^[A-Za-z0-9_-]+$/);
      expect(Buffer.from(segment, "base64url")).toEqual(b(key));
      const sent = JSON.parse(put.body as string);
      const [{ key: row, Cell }] = sent.Row;
      expect(sent.Row).toHaveLength(1);
      expect(Buffer.from(row, "base64")).toEqual(b(key));
      expect(Buffer.from(Cell[0].column, "base64")).toEqual(b(`d:${key}`));
      expect(Buffer.from(Cell[0].$, "base64")).toEqual(b(key));
      const deletion = targetOf({ name: "delete", table: "t", row: b(key), column: b(`d:${key}`) });
      const [, , deleted = "", column = ""] = deletion.path.split("/");
      expect([deleted, column].map((each) => Buffer.from(each, "base64url"))).toEqual([b(key), b(`d:${key}`)]);
      for (const { params } of [put, deletion]) expect([...params]).toEqual([["e", "b64url"]]);
    }
  });
  test("keeps every digit of its time stamp", () => {
    const put = targetOf({
      name: "put",
      table: "t",
      row: b("r"),
      column: b("d:q"),
      value: b("v"),
      timestamp: "9223372036854775806",
    });
    expect(put.body).toBe(
      '{"Row":[{"key":"cg==","Cell":[{"column":"ZDpx","timestamp":9223372036854775806,"$":"dg=="}]}]}',
    );
  });
  test("tells a family from its column without a name, and is none without a row", () => {
    expect(written({ name: "delete", table: "t", row: b("r"), column: b("d") })).toBe(
      "DELETE /default%3At/cg/ZA?e=b64url",
    );
    expect(written({ name: "delete", table: "t", row: b("r"), column: b("d:") })).toBe(
      "DELETE /default%3At/cg/ZDo?e=b64url",
    );
    const none = Buffer.alloc(0);
    expect(() => targetOf({ name: "delete", table: "t", row: none, column: undefined })).toThrow("at least one byte");
    expect(() =>
      targetOf({ name: "put", table: "t", row: none, column: b("d:q"), value: none, timestamp: undefined }),
    ).toThrow("at least one byte");
  });
});

test("an address of 16,384 characters is sent, and none that is longer", () => {
  const scan = (length: number): HBaseRequest => ({ ...SCAN, table: "t", startRow: "a".repeat(length) });
  const rest = written(scan(1)).length - "GET ".length - 1;
  expect(fits(scan(16_384 - rest))).toBe(true);
  expect(fits(scan(16_385 - rest))).toBe(false);
});
