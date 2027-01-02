/** The connection's fields: where it goes, how it signs in, and what it is refused for before a socket exists. */
import { describe, expect, test } from "bun:test";
import { type ConnectionInput, readConnectionOptions } from "../../src/connection-options";

type Fields = Record<string, string | number | boolean>;
const LOCAL = { host: "127.0.0.1", port: 8080 };
const SECURE = { mode: "verify-system" } as const;
const ANN = { user: "ann", password: "p" };
const read = (fields: Fields = {}, rest: Omit<ConnectionInput, "connection"> = {}) =>
  readConnectionOptions({ connection: { ...LOCAL, ...fields }, ...rest });

describe("the address", () => {
  test("has port 8080 where none is given, and a path prefix without an end slash", () => {
    expect(readConnectionOptions({ connection: { host: "localhost" } })).toMatchObject({
      origin: { scheme: "http", host: "localhost", port: 8_080 },
      basePath: "",
    });
    expect(read({ apiPath: "/graph/a.b/" }).basePath).toBe("/graph/a.b");
  });

  test("names the far end through a tunnel, and so does the certificate", () => {
    const options = read({}, { tls: SECURE, tunnelFarEnd: { host: "graph.test.", port: 443 } });
    expect(options.origin).toMatchObject({ scheme: "https", host: "127.0.0.1", port: 8_080 });
    expect(options.authority).toEqual({ host: "graph.test", port: 443 });
    expect(options.tls).toMatchObject({ identity: "graph.test", rejectUnauthorized: true });
    expect(read()).not.toHaveProperty("authority");
  });

  const PATHS = ["/", "graph", "/a/../x", "/a/.", "//x", "/a//b", "/a b", "/a%20b", "/a?b", "/a#b", "/a\\b", "/$x"];
  test.each(PATHS)("a path prefix %j is refused", (apiPath) => {
    expect(() => read({ apiPath })).toThrow(/^Path prefix starts with \/ .*Nothing was sent\.$/);
  });

  test("a path prefix that ends with /query is refused by name", () => {
    expect(() => read({ apiPath: "/graph/query" })).toThrow("leave that part out");
  });

  test.each(["/mutate", "/mutate/", "/mutate/x", "/graph/mutate"])(
    "a path prefix %j, behind which Dgraph takes what writes, is refused",
    (apiPath) => {
      expect(() => read({ apiPath })).toThrow(
        "Path prefix may not hold /mutate, the address Dgraph is written to by. Nothing was sent.",
      );
      expect(read({ apiPath: "/mutated" }).basePath).toBe("/mutated");
    },
  );
});

describe("the sign-in", () => {
  test("is a user's, a token's or nobody's", () => {
    expect(read().signIn).toEqual({ by: "nothing" });
    expect(read({ password: "abc" }).signIn).toEqual({ by: "token", token: "abc" });
    expect(read(ANN).signIn).toEqual({ by: "user", ...ANN, namespace: 0 });
    expect(read({ ...ANN, tenant: "12" }).signIn).toEqual({ by: "user", ...ANN, namespace: 12 });
  });

  test.each<[Fields, string]>([
    [{ user: "ann" }, "User needs a Password. Nothing was sent."],
    [{ tenant: "1" }, "Namespace belongs to a User: enter one, or clear it. Nothing was sent."],
    [{ tenant: "1", password: "x" }, "Namespace belongs to a User: enter one, or clear it. Nothing was sent."],
    ...["-1", "01", "1.0", "x", "1234567890"].map((tenant): [Fields, string] => [
      { ...ANN, tenant },
      "Namespace is a whole number of at most 9 digits, such as 0. Nothing was sent.",
    ]),
    [{ password: "a b" }, "To sign in as a user, enter User too. Nothing was sent."],
    [{ password: "a\r\nb" }, "To sign in as a user, enter User too. Nothing was sent."],
    [{ password: "x".repeat(8_193) }, "A token takes up to 8,192 printable characters"],
    [{ user: "ann", password: "x".repeat(4_097) }, "User and Password take up to 4,096 characters each."],
  ])("%j is refused", (fields, sentence) => {
    expect(() => read(fields)).toThrow(sentence);
  });
});

test("a credential reaches another machine without TLS only by consent or a tunnel", () => {
  for (const signIn of [ANN, { password: "abc" }]) {
    const remote = { ...signIn, host: "graph.test" };
    expect(() => read(remote)).toThrow("would cross the network without TLS to a host that is not this machine.");
    expect(() => read(remote, { tls: { mode: "disable" } })).toThrow("without TLS");
    expect(read({ ...remote, allowInsecureAuth: true }).tls).toBeNull();
    expect(read(remote, { tls: SECURE }).origin.scheme).toBe("https");
    expect(read(signIn, { tunnelFarEnd: { host: "graph.test", port: 80 } }).tls).toBeNull();
  }
  // Nothing of value goes with a request of nobody.
  expect(read({ host: "graph.test" }).tls).toBeNull();
});

test("no refusal of a whole sign-in holds the word for a password, which may be the password", () => {
  const signIn = { host: "graph.example", user: "groot", password: "password" };
  const wrong: Record<string, string>[] = [{}, { tenant: "x" }, { apiPath: "no" }, { apiPath: "/graph/query" }];
  for (const more of wrong) {
    let message = "";
    try {
      read({ ...signIn, ...more });
    } catch (error) {
      ({ message } = error as Error);
    }
    expect(message).toContain("Nothing was sent.");
    expect(message).not.toMatch(/password/i);
  }
});

test("TLS checks the certificate by its mode, and takes a pair of both or neither", () => {
  expect(read({}, { tls: { mode: "require" } }).tls?.rejectUnauthorized).toBe(false);
  expect(read({}, { tls: { mode: "verify-full", caCert: "CA" } }).tls).toMatchObject({ ca: Buffer.from("CA") });
  expect(() => read({}, { tls: { mode: "verify-full", clientCert: "C" } })).toThrow("give both or neither");
  expect(() => read({}, { tls: { mode: "nope" as "require" } })).toThrow("Invalid ssl.mode");
});
