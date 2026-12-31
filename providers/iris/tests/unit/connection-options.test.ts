/** What a connection is refused for before any socket, and what the host, the sign-in and the TLS settings come to. */
import { describe, expect, test } from "bun:test";
import type { TlsSettings, TunnelFarEnd } from "@libredb/provider-sdk/calls";
import { readConnectionOptions } from "../../src/connection-options";
import { IrisError } from "../../src/errors";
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
    if (!(error instanceof IrisError)) throw error;
    expect(error.kind).toBe("config");
    return error.message;
  }
  throw new Error("nothing was refused");
}

describe("the sign-in", () => {
  test("is Basic, over the UTF-8 of the name and the password", () => {
    expect(read({}).authorization).toBe(`Basic ${BASIC}`);
    const odd = read({ user: "jürgen", password: "pä:ss wörd" });
    expect(Buffer.from(odd.authorization.slice(6), "base64").toString("utf8")).toBe("jürgen:pä:ss wörd");
  });

  test("needs both a user and a password", () => {
    expect(refusal({ user: "" })).toBe("User is required. Nothing was sent.");
    expect(refusal({ password: "" })).toBe("Password is required. Nothing was sent.");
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

describe("the address", () => {
  test("the port is 52773 unless stated, and a host with a path is refused", () => {
    expect(read({}).origin).toMatchObject({ scheme: "http", host: "localhost", port: 52_773 });
    expect(read({ port: 9443 }).origin.port).toBe(9443);
    expect(refusal({ host: "localhost/iris" })).toContain("Invalid host");
    expect(refusal({ host: "" })).toContain("Invalid host");
  });

  test("a password crosses the network in the clear only through a tunnel or with consent", () => {
    const host = "iris.example";
    for (const tls of [undefined, { mode: "disable" }] as const) {
      expect(refusal({ host }, tls)).toBe(
        "The password would cross the network without TLS to a host that is not this machine. Choose an SSL mode under SSL / TLS, use an SSH tunnel, or tick Send the password without TLS. Nothing was sent.",
      );
    }
    expect(read({ host, allowInsecureAuth: true }).origin.scheme).toBe("http");
    expect(read({ host: "127.0.0.1" }).tls).toBeNull();
    expect(read({ host }, VERIFIED).origin.scheme).toBe("https");
    const tunnelled = read({ host: "127.0.0.1", port: 41_000 }, undefined, { host, port: 52_773 });
    expect(tunnelled).toMatchObject({ origin: { scheme: "http", port: 41_000 } });
  });
});

describe("the namespace and the path", () => {
  test("are USER and the path of an installation unless stated", () => {
    expect(read({})).toMatchObject({ namespace: "USER", path: "/api/atelier" });
    expect(read({ database: "%sys", apiPath: "/csp/atelier/" })).toMatchObject({
      namespace: "%SYS",
      path: "/csp/atelier",
    });
  });

  test.each(["a b", "a/b", "../x", "a?b", "%", "a%b", "x".repeat(256)])(
    "a namespace of another form: %s",
    (database) => {
      expect(refusal({ database })).toContain("Namespace is a name such as USER");
    },
  );

  test.each(["api", "/", "//", "/a//b", "/../x", "/a/./b", "/a b", "/a?b", "/a#b", "/a%2f"])(
    "a path of another form: %s",
    (apiPath) => expect(refusal({ apiPath })).toContain("Path prefix starts with /"),
  );
});

describe("the TLS settings", () => {
  const host = "iris.example";

  test("each mode states its verification, against the host's name without the root's dot", () => {
    expect(read({ host }, { mode: "disable" }, { host, port: 1 }).tls).toBeNull();
    expect(read({ host }, { mode: "require" }).tls?.rejectUnauthorized).toBe(false);
    for (const mode of ["verify-system", "verify-ca", "verify-full"] as const) {
      expect(read({ host: `${host}.` }, { mode }).tls).toEqual({ rejectUnauthorized: true, identity: host });
    }
    // The setting of the check itself, where the connection has one, goes before the mode.
    expect(read({ host }, { mode: "require", rejectUnauthorized: true }).tls?.rejectUnauthorized).toBe(true);
    expect(read({ host: "[::1]" }, VERIFIED).tls?.identity).toBe("::1");
    expect(read({ host: "127.0.0.1", port: 41_000 }, VERIFIED, { host, port: 9443 }).tls?.identity).toBe(host);
  });

  test("an authority and a client pair are handed on, and half a pair or another mode is refused", () => {
    const tls = read({ host }, { mode: "verify-ca", caCert: "CA", clientCert: "CERT", clientKey: "KEY" }).tls;
    expect(tls).toMatchObject({ ca: Buffer.from("CA"), cert: Buffer.from("CERT"), key: Buffer.from("KEY") });
    expect(refusal({ host }, { mode: "verify-ca", clientCert: "CERT", clientKey: "" })).toContain("both or neither");
    expect(refusal({ host }, { mode: "other" as never })).toContain("Invalid ssl.mode");
  });
});
