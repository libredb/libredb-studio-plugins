import { describe, expect, test } from "bun:test";
import { MAY_HAVE_RUN } from "../../src/errors";
import { refusalOf } from "../../src/refusals";
import type { HBaseRequest } from "../../src/requests";

const PUT: HBaseRequest = {
  name: "put",
  table: "t",
  row: Buffer.from("r"),
  column: Buffer.from("d:q"),
  value: Buffer.from("v"),
  timestamp: undefined,
};
const DELETE: HBaseRequest = { name: "delete", table: "t", row: Buffer.from("r"), column: undefined };
const SCAN: HBaseRequest = { name: "scan", table: "t", limit: 1, batchSize: 1 };

describe("a write", () => {
  test.each([
    [401, "", "authentication", "not-written"],
    [403, "Forbidden\r\n", "permission", "not-written"],
    [404, "Not found\r\nthe trace", "query", "not-written"],
    [400, "Bad request\r\nthe trace", "query", "not-written"],
    [400, "Bad request: Column found to be null.\r\n", "query", "not-written"],
    [503, "Unavailable\r\nthe trace", "database", "unknown"],
    [500, "", "database", "unknown"],
    [204, "", "database", "unknown"],
    [409, "", "database", "unknown"],
    // Whoever stands in front of the server may answer behind it, and in other words.
    [403, "<html><h1>Forbidden</h1></html>", "database", "unknown"],
    [404, "", "database", "unknown"],
    [404, "Not found here", "database", "unknown"],
    [400, "Forbidden\r\n", "database", "unknown"],
    [400, "Bad requests are not answered", "database", "unknown"],
    [403, "FORBIDDEN\r\n", "database", "unknown"],
    [404, "not found\r\n", "database", "unknown"],
    [400, "BAD REQUEST\r\n", "database", "unknown"],
  ] as const)("answered with %d and %j is %s, %s", (status, text, kind, fate) => {
    for (const request of [PUT, DELETE]) {
      const error = refusalOf(status, text, request, false);
      expect(error).toMatchObject({ kind, fate, status });
      expect(error.message).toEndWith(fate === "unknown" ? MAY_HAVE_RUN : "Nothing was written.");
    }
  });
});

test("a sign-in that is asked for, and one that is refused, both name Kerberos as not offered", () => {
  expect(refusalOf(401, "", SCAN, false).message).toStartWith("The server asks for a sign-in.");
  expect(refusalOf(401, "", SCAN, true).message).toStartWith("The server refused the user or the password.");
  for (const signsIn of [false, true]) expect(refusalOf(401, "", SCAN, signsIn).message).toContain("Kerberos");
});

test("a read is told by its status and by what was asked", () => {
  const said = (status: number, request: HBaseRequest) => {
    const { kind, fate, message } = refusalOf(status, "", request, false);
    expect(fate).toBeUndefined();
    return `${kind}: ${message}`;
  };
  expect(said(403, SCAN)).toBe("permission: The server refused the request: its user may not read this.");
  expect(said(404, { name: "schema", table: "t" })).toBe("query: There is no table of this name.");
  expect(said(404, { name: "version" })).toStartWith("connection: This is not the REST server of HBase.");
  for (const status of [500, 503]) expect(said(status, SCAN)).toStartWith("database: The server could not read this");
  expect(said(502, { name: "status" })).toBe("database: The server answered with status 502.");
});
