/** What a connection is refused for before any socket, and what the host, the sign-in and the TLS settings come to. */
import { describe, expect, test } from "bun:test";
import type { TlsSettings, TunnelFarEnd } from "@libredb/provider-sdk/calls";
import { readConnectionOptions } from "../../src/connection-options";
import { ChromadbError } from "../../src/errors";
import { BASIC, PASSWORD, SIGN_IN, USER } from "../helpers/credentials";

type Fields = Readonly<Record<string, string | number | boolean>>;

const VERIFIED: TlsSettings = { mode: "verify-system" };

function read(connection: Fields, tls?: TlsSettings, tunnelFarEnd?: TunnelFarEnd) {
  return readConnectionOptions({ connection: { host: "localhost", ...SIGN_IN, ...connection }, tls, tunnelFarEnd });
}

function refusal(...args: Parameters<typeof read>): string {
  try {
    read(...args);
  } catch (error) {
    if (!(error instanceof ChromadbError)) throw error;
    expect(error.kind).toBe("config");
    return error.message;
  }
  throw new Error("nothing was refused");
}

describe("the sign-in", () => {
  test("is Basic, over the UTF-8 of the name and the password", () => {
    expect(read({}).signIn).toEqual({ header: "authorization", value: `Basic ${BASIC}` });
    const odd = read({ user: "jürgen", password: "pä:ss wörd" });
    expect(Buffer.from(odd.signIn?.value.slice(6) ?? "", "base64").toString("utf8")).toBe("jürgen:pä:ss wörd");
  });

  test("is an API key where the password stands alone, which a header can hold", () => {
    expect(read({ user: "" }).signIn).toEqual({ header: "x-chroma-token", value: PASSWORD });
    expect(read({ user: "" }).secretForms).toContain(PASSWORD);
    for (const password of ["k\u00e9y", "a\nb", "a\u0000b", "\u007f"]) {
      expect(refusal({ user: "", password })).toBe(
        "API key must hold plain characters only, since it is sent as a header. Nothing was sent.",
      );
    }
  });

  test("is left out for a server open to everyone, and a user name is never sent alone", () => {
    expect(read({ user: "", password: "" })).toMatchObject({ signIn: undefined, secretForms: [] });
    expect(refusal({ password: "" })).toBe("Password is required with a user name. Nothing was sent.");
  });

  test.each(["a:b", "a\nb", "a\u0000b"])("a user name of another form is not repeated: %j", (user) => {
    const said = refusal({ user });
    expect(said).toBe(
      "User must not hold a colon, which ends the name in Basic sign-in, or a control character. Nothing was sent.",
    );
  });

  test("the forms a server's text is searched for are those of the password and of the header", () => {
    const { secretForms } = read({});
    expect(secretForms).toContain(PASSWORD);
    expect(secretForms).toContain(BASIC);
    expect(secretForms).not.toContain(USER);
  });
});

describe("the tenant and the database", () => {
  test("are optional, and any name one part of a path can hold", () => {
    expect(read({})).toMatchObject({ tenant: "default_tenant", database: undefined });
    expect(read({ tenant: "", database: "" })).toMatchObject({ tenant: "default_tenant", database: undefined });
    expect(read({ tenant: "a/b", database: "a%2Fb?#" })).toMatchObject({ tenant: "a/b", database: "a%2Fb?#" });
  });

  test.each([".", "..", "a\nb", "a\u0000", "a\ud800", "x".repeat(1_001)])("are refused: %j", (name) => {
    const form =
      "must be a name of 1 to 1,000 characters without control characters, and not one or two dots alone. Nothing was sent.";
    expect(refusal({ tenant: name })).toBe(`Tenant ${form}`);
    expect(refusal({ database: name })).toBe(`Database ${form}`);
  });
});

describe("the address", () => {
  test("the port is 8000 unless stated, and a host with a path is refused", () => {
    expect(read({}).origin).toMatchObject({ scheme: "http", host: "localhost", port: 8000 });
    expect(read({ port: 8443 }).origin.port).toBe(8443);
    expect(refusal({ host: "localhost/api" })).toContain("Invalid host");
    expect(refusal({ host: "" })).toContain("Invalid host");
  });

  test("a password crosses the network in the clear only through a tunnel or with consent", () => {
    const host = "chroma.example";
    for (const tls of [undefined, { mode: "disable" }] as const) {
      expect(refusal({ host }, tls)).toBe(
        "The password would cross the network without TLS to a host that is not this machine. Choose an SSL mode under SSL / TLS, use an SSH tunnel, or tick Send the password without TLS. Nothing was sent.",
      );
    }
    expect(read({ host, allowInsecureAuth: true }).origin.scheme).toBe("http");
    // Consent is the value true alone.
    for (const other of [false, "true", "false", 1, 0, ""]) {
      expect(refusal({ host, allowInsecureAuth: other })).toContain("would cross the network without TLS");
    }
    expect(read({ host: "127.0.0.1" }).tls).toBeNull();
    expect(read({ host }, VERIFIED).origin.scheme).toBe("https");
    const tunnelled = read({ host: "127.0.0.1", port: 41_000 }, undefined, { host, port: 8000 });
    expect(tunnelled).toMatchObject({ origin: { scheme: "http", port: 41_000 } });
    // Without a password there is nothing to keep.
    expect(read({ host, user: "", password: "" }).origin.host).toBe(host);
  });
});

describe("the TLS settings", () => {
  const host = "chroma.example";

  test("each mode states its verification, against the host's name without the root's dot", () => {
    expect(read({ host }, { mode: "disable" }, { host, port: 1 }).tls).toBeNull();
    expect(read({ host }, { mode: "require" }).tls?.rejectUnauthorized).toBe(false);
    for (const mode of ["verify-system", "verify-ca", "verify-full"] as const) {
      expect(read({ host: `${host}.` }, { mode }).tls).toEqual({ rejectUnauthorized: true, identity: host });
    }
    expect(read({ host: "[::1]" }, VERIFIED).tls?.identity).toBe("::1");
    expect(read({ host: "127.0.0.1", port: 41_000 }, VERIFIED, { host, port: 8443 }).tls?.identity).toBe(host);
  });

  test("an authority and a client pair are handed on, and half a pair or another mode is refused", () => {
    const tls = read({ host }, { mode: "verify-ca", caCert: "CA", clientCert: "CERT", clientKey: "KEY" }).tls;
    expect(tls).toMatchObject({ ca: Buffer.from("CA"), cert: Buffer.from("CERT"), key: Buffer.from("KEY") });
    expect(refusal({ host }, { mode: "verify-ca", clientCert: "CERT", clientKey: "" })).toContain("both or neither");
    expect(refusal({ host }, { mode: "other" as never })).toContain("Invalid ssl.mode");
  });
});
