/** The connection's fields read into what the transport needs (src/connection.ts), each refused by name. */
import { describe, expect, test } from "bun:test";
import { resolveConnection } from "../../src/connection";
import { formatBytes } from "../../src/provider";
import { refusalOf } from "../helpers/served";

function refused(connection: Record<string, unknown>) {
  try {
    resolveConnection({ connection: connection as never });
  } catch (error) {
    return refusalOf(error);
  }
  throw new Error("expected a refusal");
}

describe("resolveConnection", () => {
  test("trims each field and answers the three values", () => {
    expect(resolveConnection({ connection: { accountId: " abc123 ", database: "db-1", password: " tok " } })).toEqual({
      accountId: "abc123",
      databaseId: "db-1",
      token: "tok",
    });
  });

  test("a field that is not text is refused by name", () => {
    expect(refused({ accountId: 12, database: "db", password: "t" })).toEqual({
      kind: "config",
      message: "The D1 connection's Account ID is not text.",
    });
  });

  test("an empty database ID is refused as missing", () => {
    expect(refused({ accountId: "a", database: "  ", password: "t" }).message).toBe(
      "A D1 connection needs its Database ID.",
    );
  });

  test("a token holding a space is refused before anything is sent", () => {
    expect(refused({ accountId: "a", database: "d", password: "two words" }).message).toContain(
      "an HTTP header cannot carry",
    );
  });
});

describe("formatBytes", () => {
  test.each([
    [512, "512 B"],
    [2048, "2.0 KB"],
    [2_097_152, "2.0 MB"],
  ])("%d bytes read as %s", (bytes, text) => {
    expect(formatBytes(bytes)).toBe(text);
  });
});
