/** What a connection is refused for before any socket, and what its fields come to. */
import { describe, expect, test } from "bun:test";
import type { TlsSettings, TunnelFarEnd } from "@libredb/provider-sdk/calls";
import { readConnectionOptions } from "../../src/connection-options";
import { IgniteError } from "../../src/errors";
import { PASSWORD, SIGN_IN, USER } from "../helpers/credentials";

type Fields = Readonly<Record<string, string | number | boolean>>;

const VERIFIED: TlsSettings = { mode: "verify-system" };

function read(connection: Fields, tls?: TlsSettings, tunnelFarEnd?: TunnelFarEnd) {
  return readConnectionOptions({ connection: { host: "localhost", ...SIGN_IN, ...connection }, tls, tunnelFarEnd });
}

function refusal(...args: Parameters<typeof read>): string {
  try {
    read(...args);
  } catch (error) {
    if (!(error instanceof IgniteError)) throw error;
    expect(error.kind).toBe("config");
    return error.message;
  }
  throw new Error("nothing was refused");
}

describe("the sign-in", () => {
  test("is both of its fields or neither", () => {
    expect(read({}).signIn).toEqual({ user: USER, password: PASSWORD });
    expect(read({ user: "", password: "" })).toMatchObject({ signIn: undefined, secretForms: [] });
    for (const half of ["user", "password"]) {
      expect(refusal({ [half]: "" })).toBe(
        "User and Password go together: fill in both, or leave both empty. Nothing was sent.",
      );
    }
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

test("the schema is optional and has a form", () => {
  expect([read({}).schema, read({ database: "" }).schema]).toEqual([undefined, undefined]);
  expect(read({ database: "odd.Na me" }).schema).toBe("odd.Na me");
  for (const database of ["a\0b", "a\u0085b", "x".repeat(256)]) {
    expect(refusal({ database })).toBe(
      "Schema is a name of 1 to 255 characters without a control character. Nothing was sent.",
    );
  }
});

describe("the address", () => {
  test("the port is 10800 unless stated, and a host with a path is refused", () => {
    expect(read({}).endpoint).toEqual({ host: "localhost", port: 10_800, display: "localhost:10800", tls: null });
    expect(read({ port: 443 }).endpoint.port).toBe(443);
    expect(read({ host: "[::1]" }).endpoint).toMatchObject({ host: "::1", display: "[::1]:10800" });
    expect(refusal({ host: "localhost/ignite" })).toContain("Invalid host");
    expect(refusal({ host: "" })).toContain("Invalid host");
  });

  test("a password crosses the network in the clear only through a tunnel or with consent", () => {
    const host = "db.example";
    for (const tls of [undefined, { mode: "disable" }] as const) {
      expect(refusal({ host }, tls)).toStartWith("The password would cross the network without TLS");
    }
    expect(read({ host, user: "", password: "" }).endpoint.tls).toBeNull();
    expect(read({ host, allowInsecureAuth: true }).endpoint.tls).toBeNull();
    expect(read({ host: "127.0.0.1" }).endpoint.tls).toBeNull();
    expect(read({ host }, VERIFIED).endpoint.tls).not.toBeNull();
    const tunnelled = read({ host: "127.0.0.1", port: 41_000 }, undefined, { host, port: 10_800 });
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
    // Studio's own word on the check of the certificate stands before the mode's.
    for (const rejectUnauthorized of [true, false]) {
      expect(tlsOf({ host }, { mode: "require", rejectUnauthorized })?.rejectUnauthorized).toBe(rejectUnauthorized);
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
