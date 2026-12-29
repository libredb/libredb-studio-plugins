/** What a connection is refused for before any socket, and what its fields come to. */
import { describe, expect, test } from "bun:test";
import type { TlsSettings, TunnelFarEnd } from "@libredb/provider-sdk/calls";
import { readConnectionOptions } from "../../src/connection-options";
import { TdengineError } from "../../src/errors";
import { PASSWORD, SIGN_IN, USER } from "../helpers/credentials";

type Fields = Readonly<Record<string, string | number | boolean>>;

const VERIFIED: TlsSettings = { mode: "verify-system" };

function read(connection: Fields, tls?: TlsSettings, tunnelFarEnd?: TunnelFarEnd, timezone?: string) {
  const fields = { host: "localhost", ...SIGN_IN, ...connection };
  return readConnectionOptions({ connection: fields, tls, tunnelFarEnd, timezone });
}

function refusal(...args: Parameters<typeof read>): string {
  try {
    read(...args);
  } catch (error) {
    if (!(error instanceof TdengineError)) throw error;
    expect(error.kind).toBe("config");
    return error.message;
  }
  throw new Error("nothing was refused");
}

describe("the sign-in", () => {
  test("needs a name and a password", () => {
    expect(read({})).toMatchObject({ user: USER, password: PASSWORD });
    expect(refusal({ user: "" })).toBe("User is required. Nothing was sent.");
    expect(refusal({ password: "" })).toStartWith("Password is required");
    expect(refusal({ user: "a\nb" })).toBe("User must not hold a control character. Nothing was sent.");
  });

  test("a server's text is searched for the password in each of its forms", () => {
    const { secretForms } = read({ password: 'a"b\\c/d' });
    expect(secretForms).toContain('a"b\\c/d');
    expect(secretForms).toContain('a\\"b\\\\c/d');
    expect(secretForms).toContain(encodeURIComponent('a"b\\c/d'));
    expect(secretForms).not.toContain(USER);
  });
});

test("the database is optional and has a form", () => {
  expect(read({}).database).toBeUndefined();
  expect(read({ database: "" }).database).toBeUndefined();
  expect(read({ database: "Größe 1" }).database).toBe("Größe 1");
  for (const database of ["a\0b", "a\u0085b", "x".repeat(65)]) {
    expect(refusal({ database })).toStartWith("Database is a name of 1 to 64 characters");
  }
});

describe("the time zone", () => {
  const zone = (timezone?: string): string => read({}, undefined, undefined, timezone).timezone;

  test("is UTC unless stated, and is a name", () => {
    expect([zone(), zone(""), zone("UTC"), zone("Etc/UTC"), zone("GMT")]).toEqual(["UTC", "UTC", "UTC", "UTC", "UTC"]);
    expect([zone("Europe/Rome"), zone("Asia/Kolkata")]).toEqual(["Europe/Rome", "Asia/Kolkata"]);
  });

  test.each(["+03:00", "-05:30", "+0300", "No/Where", "'; drop"])("%s is refused", (timezone) => {
    expect(refusal({}, undefined, undefined, timezone)).toBe(
      `${timezone} is not the name of a time zone, such as Europe/Rome. Nothing was sent.`,
    );
  });
});

describe("the address", () => {
  test("the port is 6041 unless stated, and a host with a path is refused", () => {
    expect(read({}).endpoint).toEqual({ host: "localhost", port: 6041, display: "localhost:6041", tls: null });
    expect(read({ port: 443 }).endpoint.port).toBe(443);
    expect(read({ host: "[::1]" }).endpoint).toMatchObject({ host: "::1", display: "[::1]:6041" });
    expect(refusal({ host: "localhost/ws" })).toContain("Invalid host");
    expect(refusal({ host: "" })).toContain("Invalid host");
  });

  test("a password crosses the network in the clear only through a tunnel or with consent", () => {
    const host = "db.example";
    for (const tls of [undefined, { mode: "disable" }] as const) {
      expect(refusal({ host }, tls)).toStartWith("The password would cross the network without TLS");
    }
    expect(read({ host, allowInsecureAuth: true }).endpoint.tls).toBeNull();
    expect(read({ host: "127.0.0.1" }).endpoint.tls).toBeNull();
    expect(read({ host }, VERIFIED).endpoint.tls).not.toBeNull();
    const tunnelled = read({ host: "127.0.0.1", port: 41_000 }, undefined, { host, port: 6041 });
    expect(tunnelled.endpoint).toMatchObject({ port: 41_000, tls: null });
  });
});

describe("the TLS settings", () => {
  const host = "db.example";
  const tlsOf = (...args: Parameters<typeof read>) => read(...args).endpoint.tls;

  test("each mode states its verification, against the host's name without the root's dot", () => {
    expect(tlsOf({ host }, { mode: "require" })?.rejectUnauthorized).toBe(false);
    for (const mode of ["verify-system", "verify-ca", "verify-full"] as const) {
      expect(tlsOf({ host: `${host}.` }, { mode })).toEqual({ rejectUnauthorized: true, identity: host });
    }
    expect(tlsOf({ host: "[::1]" }, VERIFIED)?.identity).toBe("::1");
    expect(tlsOf({ host: "127.0.0.1", port: 41_000 }, VERIFIED, { host, port: 443 })?.identity).toBe(host);
  });

  test("an authority and a client pair are handed on, and half a pair or another mode is refused", () => {
    const tls = tlsOf({ host }, { mode: "verify-ca", caCert: "CA", clientCert: "CERT", clientKey: "KEY" });
    expect(tls).toMatchObject({ ca: Buffer.from("CA"), cert: Buffer.from("CERT"), key: Buffer.from("KEY") });
    expect(refusal({ host }, { mode: "verify-ca", clientCert: "CERT", clientKey: "" })).toContain("both or neither");
    expect(refusal({ host }, { mode: "other" as never })).toContain("Invalid ssl.mode");
  });
});
