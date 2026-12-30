/** The connection's fields as the package dials them, and each it refuses before a socket exists. */
import { describe, expect, test } from "bun:test";
import type { TlsSettings } from "@libredb/provider-sdk/calls";
import { readConnectionOptions } from "../../src/connection-options";
import { PASSWORD, SIGN_IN, USER } from "../helpers/credentials";

const CA = "-----BEGIN CERTIFICATE-----";
const FULL: TlsSettings = { mode: "verify-full", caCert: CA };

const read = (
  connection: Readonly<Record<string, string | number>> = {},
  tls: TlsSettings | undefined = FULL,
  tunnelFarEnd?: { readonly host: string; readonly port: number },
) =>
  readConnectionOptions({
    connection: { host: "db.example", ...SIGN_IN, ...connection },
    tls,
    ...(tunnelFarEnd === undefined ? {} : { tunnelFarEnd }),
  });

test("the fields become an address with its TLS, a user and a schema", () => {
  expect(read({ database: "Sales" })).toMatchObject({
    endpoint: {
      host: "db.example",
      port: 8563,
      display: "db.example:8563",
      tls: { rejectUnauthorized: true, ca: Buffer.from(CA), identity: "db.example" },
    },
    user: USER,
    password: PASSWORD,
    schema: "Sales",
  });
  expect(read({ port: 9563 }).endpoint.port).toBe(9563);
  expect(read().schema).toBeUndefined();
});

test("an IPv6 address is dialled without its brackets and named with them", () => {
  const { host, display, tls } = read({ host: "::1" }).endpoint;
  expect([host, display, tls.identity]).toEqual(["::1", "[::1]:8563", "::1"]);
});

describe("TLS", () => {
  test.each<readonly [string, TlsSettings | undefined]>([
    ["no settings", undefined],
    ["no TLS", { mode: "disable" }],
    ["TLS without a check", { mode: "require" }],
    ["a check that is taken back", { mode: "verify-full", caCert: CA, rejectUnauthorized: false }],
  ])("%s is refused", (_, tls) => {
    expect(() =>
      readConnectionOptions({ connection: { host: "db.example", ...SIGN_IN }, ...(tls === undefined ? {} : { tls }) }),
    ).toThrow("Exasol takes TLS only.");
  });

  test("a certificate is needed but for an authority the machine knows", () => {
    for (const mode of ["verify-ca", "verify-full"] as const) {
      expect(() => read({}, { mode })).toThrow("Paste the server's certificate");
      expect(() => read({}, { mode, caCert: "" })).toThrow("Paste the server's certificate");
      expect(read({}, { mode, caCert: CA }).endpoint.tls.rejectUnauthorized).toBe(true);
    }
    expect(read({}, { mode: "verify-system" }).endpoint.tls).toEqual({
      rejectUnauthorized: true,
      identity: "db.example",
    });
    expect(read({}, { mode: "verify-system", caCert: CA }).endpoint.tls.ca).toEqual(Buffer.from(CA));
  });

  test("a client certificate is refused, and an empty field is none", () => {
    expect(() => read({}, { ...FULL, clientCert: CA })).toThrow("asks for no client certificate");
    expect(() => read({}, { ...FULL, clientKey: "key" })).toThrow("asks for no client certificate");
    expect(() => read({}, { ...FULL, clientCert: "", clientKey: "" })).not.toThrow();
  });

  test("the certificate is that of the host, of the far end of a tunnel, or of the name that is given", () => {
    const far = { host: "far.example", port: 9563 };
    expect(read({ host: "db.example." }).endpoint.tls.identity).toBe("db.example");
    expect(read({ host: "127.0.0.1" }, FULL, far).endpoint).toMatchObject({
      host: "127.0.0.1",
      display: "far.example:9563",
      tls: { identity: "far.example" },
    });
    expect(read({ tlsServerName: "localhost" }, FULL, far).endpoint.tls.identity).toBe("localhost");
    expect(read({ tlsServerName: "[::1]" }).endpoint.tls.identity).toBe("::1");
    expect(read({ tlsServerName: "" }).endpoint.tls.identity).toBe("db.example");
    for (const tlsServerName of ["a name", "https://db.example", "a\nb"]) {
      expect(() => read({ tlsServerName })).toThrow("TLS server name takes one host name or address");
    }
  });
});

describe("a field that cannot be used", () => {
  test.each([
    [{ user: "" }, "User is required."],
    [{ user: "a\nb" }, "User must not hold a control character."],
    [{ password: "" }, "Password is required."],
    [{ host: "localhost/ABCDEF0123" }, "A fingerprint, as in Exasol's own tools, is not used"],
    [{ host: "node1,node2" }, "Host takes one host name or address."],
    [{ host: "node1..3" }, "Host takes one host name or address."],
    [{ database: "x".repeat(129) }, "Schema is a name of 1 to 128 characters"],
    [{ database: "a\u0000b" }, "Schema is a name of 1 to 128 characters"],
  ])("%j is refused, and nothing is sent", (connection, sentence) => {
    expect(() => read(connection)).toThrow(sentence);
    try {
      read(connection);
    } catch (error) {
      expect(error).toMatchObject({ kind: "config" });
      expect((error as Error).message).toEndWith("Nothing was sent.");
    }
  });
});

test("the forms of the password hold it as it stands in JSON", () => {
  expect(read({ password: 'a"b\\c' }).secretForms).toContain('a\\"b\\\\c');
});
