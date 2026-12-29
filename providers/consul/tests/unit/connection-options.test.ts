/** What a connection is refused for before any socket, and what its fields come to. */
import { describe, expect, test } from "bun:test";
import type { TlsSettings, TunnelFarEnd } from "@libredb/provider-sdk/calls";
import { readConnectionOptions } from "../../src/connection-options";
import { ConsulError } from "../../src/errors";
import { SIGN_IN, TOKEN } from "../helpers/credentials";

type Fields = Readonly<Record<string, string | number | boolean>>;

const read = (connection: Fields, tls?: TlsSettings, tunnelFarEnd?: TunnelFarEnd) =>
  readConnectionOptions({ connection: { host: "localhost", ...connection }, tls, tunnelFarEnd });

function refusal(...args: Parameters<typeof read>): string {
  try {
    read(...args);
  } catch (error) {
    if (!(error instanceof ConsulError)) throw error;
    expect(error.kind).toBe("config");
    return error.message;
  }
  throw new Error("nothing was refused");
}

test("a host alone is an agent without a token, on 8500, in its own datacenter", () => {
  expect(read({})).toEqual({
    origin: { scheme: "http", host: "localhost", port: 8500 },
    tls: null,
    token: "",
    datacenter: undefined,
    secretForms: [],
  });
});

describe("the token", () => {
  test("is kept, and its forms are what a server's text is searched for", () => {
    const { token, secretForms } = read(SIGN_IN);
    expect(token).toBe(TOKEN);
    expect(secretForms).toContain(TOKEN);
    expect(secretForms).toContain(encodeURIComponent(TOKEN));
  });

  test.each(["a b", "a\nb", "a\u0000", "\u015fifre", " token", "token\u007f", "a".repeat(1025)])(
    "%j is no header's",
    (password) => {
      expect(refusal({ password })).toBe(
        "ACL token must hold at most 1,024 plain characters without spaces, since it is sent as a header. Nothing was sent.",
      );
    },
  );
});

describe("a token without TLS", () => {
  const host = "agent.example";

  test("goes to this machine, through a tunnel or with consent alone", () => {
    expect(refusal({ host, ...SIGN_IN })).toStartWith("The ACL token would cross the network without TLS");
    expect(refusal({ host, ...SIGN_IN }, { mode: "disable" })).toContain("without TLS");
    expect(read({ host: "127.0.0.1", ...SIGN_IN }).tls).toBeNull();
    expect(read({ host, ...SIGN_IN, allowInsecureAuth: true }).origin.scheme).toBe("http");
    expect(read({ host: "127.0.0.1", port: 41_000, ...SIGN_IN }, undefined, { host, port: 8500 }).tls).toBeNull();
    expect(read({ host, ...SIGN_IN }, { mode: "require" }).origin.scheme).toBe("https");
  });

  test("is no question where there is none", () => {
    expect(read({ host }).origin).toEqual({ scheme: "http", host, port: 8500 });
  });
});

describe("the TLS settings", () => {
  const host = "agent.example";

  test("each mode states its verification, against the far end's name without the root's dot", () => {
    expect(read({ host }, { mode: "require" }).tls?.rejectUnauthorized).toBe(false);
    for (const mode of ["verify-system", "verify-ca", "verify-full"] as const) {
      expect(read({ host: `${host}.` }, { mode }).tls).toEqual({ rejectUnauthorized: true, identity: host });
    }
    const tunnelled = read({ host: "127.0.0.1", port: 41_000 }, { mode: "verify-full" }, { host, port: 8500 });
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

test("a datacenter is a name of letters, digits, - and _", () => {
  expect(read({ database: "eu-west_1" }).datacenter).toBe("eu-west_1");
  expect(read({ database: "" }).datacenter).toBeUndefined();
  for (const database of ["a b", "a&index=1", "dc1\n", "\u0131", "d".repeat(129)]) {
    expect(refusal({ database })).toBe(
      "Datacenter must hold at most 128 letters, digits, - and _ only. Nothing was sent.",
    );
  }
});
