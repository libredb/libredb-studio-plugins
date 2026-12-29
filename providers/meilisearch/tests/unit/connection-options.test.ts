/** What a connection is refused for before any socket, and what its fields come to. */
import { describe, expect, test } from "bun:test";
import type { TlsSettings, TunnelFarEnd } from "@libredb/provider-sdk/calls";
import { readConnectionOptions } from "../../src/connection-options";
import { MeilisearchError } from "../../src/errors";
import { KEY, SIGN_IN } from "../helpers/credentials";

type Fields = Readonly<Record<string, string | number | boolean>>;

const read = (connection: Fields, tls?: TlsSettings, tunnelFarEnd?: TunnelFarEnd) =>
  readConnectionOptions({ connection: { host: "localhost", ...connection }, tls, tunnelFarEnd });

function refusal(...args: Parameters<typeof read>): string {
  try {
    read(...args);
  } catch (error) {
    if (!(error instanceof MeilisearchError)) throw error;
    expect(error.kind).toBe("config");
    return error.message;
  }
  throw new Error("nothing was refused");
}

test("a host alone is a server without a key, on 7700", () => {
  expect(read({})).toEqual({
    origin: { scheme: "http", host: "localhost", port: 7700 },
    tls: null,
    key: "",
    secretForms: [],
  });
});

describe("the key", () => {
  test("is kept, and its forms are what a server's text is searched for", () => {
    const { key, secretForms } = read(SIGN_IN);
    expect(key).toBe(KEY);
    expect(secretForms).toContain(KEY);
    expect(secretForms).toContain(encodeURIComponent(KEY));
  });

  test.each(["a b", "a\nb", "a\u0000", "\u015fifre", " key", "key\u007f"])("%j is no header's", (password) => {
    expect(refusal({ password })).toBe(
      "API key must hold plain characters without spaces only, since it is sent as a header. Nothing was sent.",
    );
  });
});

describe("a key without TLS", () => {
  const host = "search.example";

  test("goes to this machine, through a tunnel or with consent alone", () => {
    expect(refusal({ host, ...SIGN_IN })).toStartWith("The API key would cross the network without TLS");
    expect(refusal({ host, ...SIGN_IN }, { mode: "disable" })).toContain("without TLS");
    expect(read({ host: "127.0.0.1", ...SIGN_IN }).tls).toBeNull();
    expect(read({ host, ...SIGN_IN, allowInsecureAuth: true }).origin.scheme).toBe("http");
    expect(read({ host: "127.0.0.1", port: 41_000, ...SIGN_IN }, undefined, { host, port: 7700 }).tls).toBeNull();
    expect(read({ host, ...SIGN_IN }, { mode: "require" }).origin.scheme).toBe("https");
  });

  test("is no question where there is none", () => {
    expect(read({ host }).origin).toEqual({ scheme: "http", host, port: 7700 });
  });
});

describe("the TLS settings", () => {
  const host = "search.example";

  test("each mode states its verification, against the far end's name without the root's dot", () => {
    expect(read({ host }, { mode: "require" }).tls?.rejectUnauthorized).toBe(false);
    for (const mode of ["verify-system", "verify-ca", "verify-full"] as const) {
      expect(read({ host: `${host}.` }, { mode }).tls).toEqual({ rejectUnauthorized: true, identity: host });
    }
    const tunnelled = read({ host: "127.0.0.1", port: 41_000 }, { mode: "verify-full" }, { host, port: 7700 });
    expect(tunnelled).toMatchObject({ origin: { host: "127.0.0.1", port: 41_000 }, tls: { identity: host } });
    expect(read({ host: "[::1]" }, { mode: "verify-full" }).tls?.identity).toBe("::1");
  });

  test("an authority and a client pair are handed on, and half a pair or another mode is refused", () => {
    const { tls } = read({ host }, { mode: "verify-ca", caCert: "CA", clientCert: "CERT", clientKey: "KEY" });
    expect(tls).toMatchObject({ ca: Buffer.from("CA"), cert: Buffer.from("CERT"), key: Buffer.from("KEY") });
    expect(refusal({ host }, { mode: "verify-ca", clientCert: "CERT", clientKey: "" })).toContain("both or neither");
    expect(refusal({ host }, { mode: "other" as never })).toContain("Invalid ssl.mode");
  });
});

test("a host that rewrites the address is refused", () => {
  expect(refusal({ host: "localhost/x" })).toContain("Invalid host");
  expect(refusal({ host: "" })).toContain("Invalid host");
});
