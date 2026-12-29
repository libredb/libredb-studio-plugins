/** The places a token names, and every token that names none. */
import { expect, test } from "bun:test";
import { tokenScope } from "../../src/token-scope";

const token = (claims: unknown) => `e30.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.c2ln`;

test("the names of a signed token are read from its claims", () => {
  expect(tokenScope(token({ NS: "shop", DB: "live", AC: "web" }))).toEqual({ namespace: "shop", database: "live" });
  expect(tokenScope(token({ NS: "shop" }))).toEqual({ namespace: "shop" });
});

test.each([
  ["a token of a root user", token({ ID: "root" })],
  ["a database without its namespace", token({ DB: "live" })],
  ["names that are no text", token({ NS: 1, DB: 2 })],
  ["claims that are a list", token(["NS"])],
  ["claims that are null", token(null)],
  ["claims that are no JSON", "e30.e30x.c2ln"],
  ["two parts", "e30.e30"],
  ["a grant's key", "surreal-bearer-abc-def"],
])("%s names no place", (_, each) => {
  expect(tokenScope(each)).toEqual({});
});
