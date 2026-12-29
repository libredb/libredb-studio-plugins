/** What an open's fields become, and every connection refused before a channel exists. */
import { describe, expect, test } from "bun:test";
import { readConnectionOptions } from "../../src/connection-options";
import { NO_EGRESS_SERVICE } from "../../src/egress";
import { SurrealdbError } from "../../src/errors";
import { type Opening, openContext, PASSWORD, USER } from "../helpers/served";

type Fields = Readonly<Record<string, unknown>>;

const ROOT: Fields = { host: "localhost", user: USER, password: PASSWORD };
const PLACE: Fields = { database: "shop", schema: "live" };
const BASIC = Buffer.from(`${USER}:${PASSWORD}`).toString("base64");
const VERIFIED: Opening = { tls: { mode: "verify-system" } };

const read = (fields: Fields = {}, opening: Opening = {}) =>
  readConnectionOptions(openContext({ ...ROOT, ...fields }, opening));

function refusal(fields: Fields, opening: Opening = {}): string {
  try {
    read(fields, opening);
  } catch (error) {
    if (!(error instanceof SurrealdbError)) throw error;
    expect(error.kind).toBe("config");
    return error.message;
  }
  throw new Error("the connection was taken");
}

const token = (claims: unknown) => `e30.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.c2ln`;
const withToken = (claims: unknown, fields: Fields = {}): Fields => ({
  signIn: "token",
  user: "",
  password: token(claims),
  ...fields,
});

describe("the sign-in", () => {
  test("of a root user is Basic alone, and holds it to no place", () => {
    expect(read(PLACE)).toMatchObject({
      target: "dns:localhost:8000",
      headers: { authorization: `Basic ${BASIC}` },
      scope: { namespace: "shop", database: "live" },
      heldTo: {},
      signIn: "root",
      user: USER,
    });
    expect(read().headers).toEqual({ authorization: `Basic ${BASIC}` });
    expect(read().scope).toEqual({});
  });

  test("of a namespace's or a database's user names its level and is held to it", () => {
    const namespace = read({ ...PLACE, signIn: "namespace" });
    expect(namespace.headers).toEqual({ authorization: `Basic ${BASIC}`, "surreal-auth-ns": "shop" });
    expect(namespace.heldTo).toEqual({ namespace: "shop" });
    const database = read({ ...PLACE, signIn: "database" });
    expect(database.headers).toEqual({
      authorization: `Basic ${BASIC}`,
      "surreal-auth-ns": "shop",
      "surreal-auth-db": "live",
    });
    expect(database.heldTo).toEqual({ namespace: "shop", database: "live" });
  });

  test("is over the UTF-8 of the name and the password", () => {
    const { authorization } = read({ user: "j\u00fcrgen", password: "p\u00e4:ss" }).headers;
    expect(Buffer.from(authorization?.slice(6) ?? "", "base64").toString()).toBe("j\u00fcrgen:p\u00e4:ss");
  });

  test("of a token takes the place the token names where the fields name none", () => {
    const options = read(withToken({ NS: "shop", DB: "live" }));
    expect(options.headers).toEqual({ authorization: `Bearer ${token({ NS: "shop", DB: "live" })}` });
    expect(options.scope).toEqual({ namespace: "shop", database: "live" });
    expect(options.heldTo).toEqual({ namespace: "shop", database: "live" });
    expect(read(withToken({ NS: "shop" }, { database: "shop", schema: "live" }))).toMatchObject({
      scope: { namespace: "shop", database: "live" },
      heldTo: { namespace: "shop" },
    });
    expect(read(withToken({}, PLACE))).toMatchObject({ scope: { namespace: "shop", database: "live" }, heldTo: {} });
  });

  test("a token of another place than the fields name is refused by that place", () => {
    const sentence =
      "This token belongs to the database live of shop. Clear Namespace and Database, or use another token. Nothing was sent.";
    expect(refusal(withToken({ NS: "shop", DB: "live" }, { database: "other" }))).toBe(sentence);
    expect(refusal(withToken({ NS: "shop", DB: "live" }, { database: "shop", schema: "test" }))).toBe(sentence);
    expect(refusal(withToken({ NS: "shop" }, { database: "other" }))).toContain("belongs to the namespace shop.");
  });

  test("the forms of the secret hold the password, its base64 and the whole sign-in", () => {
    const { secretForms } = read();
    for (const form of [PASSWORD, BASIC.replace(/=+$/, "")]) expect(secretForms).toContain(form);
    expect(read(withToken({ NS: "shop" })).secretForms).toContain(token({ NS: "shop" }));
  });
});

describe("a refusal", () => {
  test.each<[string, Fields, string]>([
    ["no user", { user: "" }, "User is required"],
    ["a colon in the user", { user: "a:b" }, "User must not hold a colon"],
    ["a line end in the user", { user: "a\nb" }, "User must not hold a colon"],
    ["no password", { password: "" }, "Password is required"],
    ["no token", { signIn: "token", user: "", password: "" }, "Token is required"],
    ["a user beside a token", withToken({}, { user: "a" }), "A token needs no User. Clear the field."],
    ["a token of two lines", { signIn: "token", user: "", password: "ab\ncd" }, "The token holds a character"],
    ["another sign-in", { signIn: "scope" }, "signIn must be"],
    ["a namespace user without one", { signIn: "namespace" }, "Namespace is required for a namespace user"],
    ["a database user without one", { signIn: "database", database: "a" }, "Database is required"],
    ["a database user without a namespace", { signIn: "database", schema: "a" }, "Namespace is required"],
    ["a database alone", { schema: "live" }, "Database needs the Namespace"],
    ["a namespace outside ASCII", { database: "\u00fc" }, "only printable ASCII can"],
    ["a space at an end", { database: "a " }, "cannot be named in a request"],
    ["no host", { host: undefined }, "host"],
    ["a port in the host", { host: "db1:8000" }, "put the port in Port"],
    ["a bad port", { port: 70_000 }, "port"],
    ["a user that is no text", { user: 1 }, "user must be text"],
    ["a consent that is none", { allowInsecureAuth: "yes" }, "allowInsecureAuth must be true or false"],
  ])("of %s says which field, and nothing was sent", (_, fields, words) => {
    const sentence = refusal(fields);
    expect(sentence).toContain(words);
    expect(sentence).not.toContain(PASSWORD);
  });

  test("of a password without TLS names what to do, and TLS, a tunnel or the consent lift it", () => {
    const remote = { host: "db1.example" };
    expect(refusal(remote)).toContain("would cross the network without TLS");
    expect(read(remote, VERIFIED).tls).toBeDefined();
    expect(read({ ...remote, allowInsecureAuth: true }).tls).toBeUndefined();
    const tunnelled = read({ port: 41_000 }, { tunnelFarEnd: { host: "db1.example", port: 8000 } });
    expect(tunnelled.target).toBe("dns:localhost:41000");
  });

  test("of a call without the host's egress service", () => {
    expect(refusal({}, { socketEgress: null })).toBe(NO_EGRESS_SERVICE);
  });
});

test("a certificate is checked for the host the user named, and an address under a name no certificate has", () => {
  expect(read({ host: "db1.example." }, VERIFIED).tls).toMatchObject({ serverNameOverride: "db1.example" });
  expect(read({ host: "::1" }, VERIFIED).tls).toMatchObject({ serverNameOverride: "surrealdb.invalid" });
});
