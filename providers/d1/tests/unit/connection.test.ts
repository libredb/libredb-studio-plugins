/** The connection's fields read into what the transport needs (src/connection.ts), each refused by name. */
import { describe, expect, test } from "bun:test";
import { resolveConnection } from "../../src/connection";
import { ACCOUNT_ID, DATABASE_ID, refusalOf } from "../helpers/served";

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
    const connection = { accountId: ` ${ACCOUNT_ID} `, database: ` ${DATABASE_ID}\n`, password: " tok " };
    expect(resolveConnection({ connection })).toEqual({
      accountId: ACCOUNT_ID,
      databaseId: DATABASE_ID,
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
    expect(refused({ accountId: ACCOUNT_ID, database: "  ", password: "t" }).message).toBe(
      "A D1 connection needs its Database ID.",
    );
  });

  test("a token holding a space is refused before anything is sent", () => {
    expect(refused({ accountId: ACCOUNT_ID, database: DATABASE_ID, password: "two words" }).message).toContain(
      "an HTTP header cannot carry",
    );
  });

  test.each([
    ["the database's name", { database: "my-database" }, "The Database ID is not a UUID"],
    ["a UUID with a path after it", { database: `${DATABASE_ID}/../x` }, "The Database ID is not a UUID"],
    ["an account ID one digit short", { accountId: ACCOUNT_ID.slice(1) }, "The Account ID is not the 32 hexadecimal"],
    ["an account's name", { accountId: "My Account" }, "The Account ID is not the 32 hexadecimal"],
  ])("%s is refused by its form", (_label, over, words) => {
    const refusal = refused({ accountId: ACCOUNT_ID, database: DATABASE_ID, password: "t", ...over });
    expect(refusal).toEqual({ kind: "config", message: expect.stringContaining(words) });
    expect(refusal.message).toEndWith("so nothing was sent.");
  });
});
