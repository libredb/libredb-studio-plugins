/** The connection's fields: where it goes, how it signs in, and what it is refused for before a socket exists. */
import { describe, expect, test } from "bun:test";
import { type ConnectionInput, readConnectionOptions } from "../../src/connection-options";

type Fields = Record<string, string | number | boolean>;
const SECURE = { mode: "verify-system" } as const;
const ANN = { user: "ann", password: "p" };
const read = (fields: Fields = {}, rest: Omit<ConnectionInput, "connection"> = {}) =>
  readConnectionOptions({ connection: { host: "127.0.0.1", port: 4_200, ...fields }, ...rest });
const basic = (text: string): string => `Basic ${Buffer.from(text, "utf8").toString("base64")}`;

describe("the address", () => {
  test("has port 4200 where none is given", () => {
    expect(readConnectionOptions({ connection: { host: "localhost" } }).origin).toMatchObject({
      scheme: "http",
      host: "localhost",
      port: 4_200,
    });
  });

  test("names the far end through a tunnel, and so does the certificate", () => {
    const options = read({}, { tls: SECURE, tunnelFarEnd: { host: "crate.test.", port: 443 } });
    expect(options.origin).toMatchObject({ scheme: "https", host: "127.0.0.1", port: 4_200 });
    expect(options.authority).toEqual({ host: "crate.test", port: 443 });
    expect(options.tls).toMatchObject({ identity: "crate.test", rejectUnauthorized: true });
    expect(read()).not.toHaveProperty("authority");
  });

  test.each(["crate.test/path", "https://crate.test", "a b", ""])("a host %j is refused", (host) => {
    expect(() => read({ host })).toThrow();
  });
});

describe("the sign-in", () => {
  test.each<[Fields, string | undefined, boolean]>([
    [{}, undefined, false],
    // For a server that knows the address or the certificate.
    [{ user: "ann" }, basic("ann:"), false],
    [ANN, basic("ann:p"), true],
    [{ user: "änn", password: "p:\u00fc" }, basic("änn:p:\u00fc"), true],
  ])("of %j", (fields, authorization, hasProof) => {
    expect(read(fields)).toMatchObject({ authorization, hasProof });
  });

  test("a client certificate is a proof as well", () => {
    const tls = { mode: "verify-full", clientCert: "C", clientKey: "K" } as const;
    expect(read({ user: "ann" }, { tls }).hasProof).toBe(true);
    expect(read({ user: "ann" }, { tls: SECURE }).hasProof).toBe(false);
  });

  test("the forms of the password are known, and of none there are none", () => {
    expect(read(ANN).secretForms).toContain("p");
    expect(read({ user: "ann" }).secretForms).toEqual([]);
  });

  test.each<[Fields, string]>([
    [{ password: "p" }, "User is required with a password. Nothing was sent."],
    [{ user: "a:b", password: "p" }, "User must not hold a colon"],
    [{ user: "a\nb" }, "User must not hold a colon"],
    [{ user: "ann", password: "x".repeat(4_097) }, "User and Password take up to 4,096 characters each."],
  ])("%j is refused", (fields, sentence) => {
    expect(() => read(fields)).toThrow(sentence);
  });
});

describe("the schema", () => {
  test.each(["doc", "MySchema", "a-b_c", "x'y", "x".repeat(255)])("%j goes into the header", (database) => {
    expect(read({ database }).schema).toBe(database);
  });

  test("is the server's own where none is given", () => {
    expect(read().schema).toBeUndefined();
    expect(read({ database: "" }).schema).toBeUndefined();
  });

  const WRONG = ["a.b", "a,b", "a b", 'a"b', "a/b", "a\\b", "a<b", "a>b", "a|b", "a*b", "a?b", "a#b", "é", "a\r\nb"];
  test.each([...WRONG, "x".repeat(256)])("%j is refused, and not repeated", (database) => {
    expect(() => read({ database })).toThrow(
      "Schema must be a name of ASCII letters, digits and signs, since it goes into a header of the request. Write another name in front of the table. Nothing was sent.",
    );
  });
});

test("a password reaches another machine without TLS only by consent or a tunnel", () => {
  const remote = { ...ANN, host: "crate.test" };
  expect(() => read(remote)).toThrow("would cross the network without TLS to a host that is not this machine.");
  expect(() => read(remote, { tls: { mode: "disable" } })).toThrow("without TLS");
  expect(read({ ...remote, allowInsecureAuth: true }).tls).toBeNull();
  expect(read(remote, { tls: SECURE }).origin.scheme).toBe("https");
  expect(read(ANN, { tunnelFarEnd: { host: "crate.test", port: 80 } }).tls).toBeNull();
  // A name alone is no secret.
  expect(read({ host: "crate.test" }).tls).toBeNull();
  expect(read({ host: "crate.test", user: "ann" }).tls).toBeNull();
});

test("TLS checks the certificate by its mode, and takes a pair of both or neither", () => {
  expect(read({}, { tls: { mode: "require" } }).tls?.rejectUnauthorized).toBe(false);
  expect(read({}, { tls: { mode: "verify-full", caCert: "CA" } }).tls).toMatchObject({ ca: Buffer.from("CA") });
  expect(() => read({}, { tls: { mode: "verify-full", clientCert: "C" } })).toThrow("give both or neither");
  expect(() => read({}, { tls: { mode: "nope" as "require" } })).toThrow("Invalid ssl.mode");
});
