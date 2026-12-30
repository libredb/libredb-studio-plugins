/** What a connection is refused for before any socket, and what the host, the sign-in, Context and TLS come to. */
import { describe, expect, test } from "bun:test";
import type { TlsSettings, TunnelFarEnd } from "@libredb/provider-sdk/calls";
import { readConnectionOptions } from "../../src/connection-options";
import { DremioError } from "../../src/errors";
import { PASSWORD, PASSWORD_FIELDS, TOKEN, TOKEN_FIELDS, USER } from "../helpers/credentials";

type Fields = Readonly<Record<string, string | number | boolean>>;

const VERIFIED: TlsSettings = { mode: "verify-system" };
const host = "dremio.example.org";

function read(connection: Fields, tls?: TlsSettings, tunnelFarEnd?: TunnelFarEnd) {
  return readConnectionOptions({ connection: { ...PASSWORD_FIELDS, ...connection }, tls, tunnelFarEnd });
}

function refusal(...args: Parameters<typeof read>): string {
  try {
    read(...args);
  } catch (error) {
    if (!(error instanceof DremioError)) throw error;
    expect(error.kind).toBe("config");
    return error.message;
  }
  throw new Error("nothing was refused");
}

describe("the sign-in", () => {
  test("is a user and a password unless a token is chosen", () => {
    const password = { kind: "password", user: USER, password: PASSWORD } as const;
    expect(read({}).signIn).toEqual(password);
    expect(read({ authMethod: "password" }).signIn).toEqual(password);
    expect(read({ ...TOKEN_FIELDS, user: "" }).signIn).toEqual({ kind: "token", token: TOKEN });
  });

  test.each([
    [{ user: "" }, "Enter User, or choose Access token under Sign-in."],
    [{ password: "" }, "Enter Password or token."],
    [{ password: "a\ud800" }, "Password holds half of a character"],
    [{ authMethod: "oauth" }, "Sign-in must be password or token."],
    [{ authMethod: "token" }, "An access token signs in without a user. Clear User."],
    [{ authMethod: "token", user: "", password: "" }, "Enter Password or token."],
    [{ authMethod: "token", user: "", password: "a b" }, "holds white space or a character that is not ASCII"],
    [{ authMethod: "token", user: "", password: "x".repeat(8_193) }, "longer than 8,192 characters"],
  ] as readonly (readonly [Readonly<Partial<Record<"user" | "password" | "authMethod", string>>>, string])[])(
    "is refused where it is not whole: %#",
    (fields, words) => {
      const said = refusal(fields);
      expect(said).toContain(words);
      expect(said).toEndWith("Nothing was sent.");
      if (fields.password !== undefined && fields.password !== "") expect(said).not.toContain(fields.password);
    },
  );

  test("the forms a server's text is searched for are those of the credential and not of the user", () => {
    const { secretForms } = read({});
    expect(secretForms).toContain(PASSWORD);
    expect(secretForms).toContain(Buffer.from(PASSWORD).toString("base64").replace(/=+$/, ""));
    expect(secretForms).not.toContain(USER);
    expect(read({ ...TOKEN_FIELDS, user: "" }).secretForms).toContain(TOKEN);
  });
});

describe("the address", () => {
  test("the port is 9047 unless stated, and a host with a path is refused", () => {
    expect(read({}).origin).toMatchObject({ scheme: "http", host: "127.0.0.1", port: 9047 });
    expect(read({ port: 443 }).origin.port).toBe(443);
    for (const bad of ["localhost/ui", "", "a b"]) expect(refusal({ host: bad })).toContain("Invalid host");
  });

  test.each(["dremio.cloud", "api.dremio.cloud", "DREMIO.CLOUD.", "api.eu.dremio.cloud"])(
    "%s is Dremio Cloud",
    (cloud) => {
      expect(refusal({ host: cloud }, VERIFIED)).toBe(
        "This is an address of Dremio Cloud, which has another API. This package connects to Dremio Software. Nothing was sent.",
      );
      expect(refusal({}, VERIFIED, { host: cloud, port: 443 })).toContain("Dremio Cloud");
    },
  );

  test.each(["dremio.cloud.example.org", "mydremio.cloud"])("%s is not", (name) => {
    expect(read({ host: name }, VERIFIED).origin.host).toBe(name);
  });

  test("a password or a token crosses the network in the clear only through a tunnel or with consent", () => {
    for (const fields of [{}, { ...TOKEN_FIELDS, user: "" }]) {
      expect(refusal({ ...fields, host }, { mode: "disable" })).toBe(
        "The password or token would cross the network without TLS to a host that is not this machine. Choose an SSL mode under SSL / TLS, use an SSH tunnel, or tick Send the password without TLS. Nothing was sent.",
      );
      expect(read({ ...fields, host, allowInsecureAuth: true }).origin.scheme).toBe("http");
      expect(read({ ...fields, host }, VERIFIED).origin.scheme).toBe("https");
      expect(read({ ...fields, port: 41_000 }, undefined, { host, port: 9047 }).origin.port).toBe(41_000);
    }
  });

  test("through a tunnel the server is told the name and port it knows itself by", () => {
    const tunnelled = read({ port: 41_000 }, VERIFIED, { host: `${host}.`, port: 9047 });
    expect(tunnelled.origin).toMatchObject({ scheme: "https", host: "127.0.0.1", port: 41_000 });
    expect(tunnelled.authority).toEqual({ host, port: 9047 });
    expect(tunnelled.tls?.identity).toBe(host);
    expect(read({ host }, VERIFIED).authority).toBeUndefined();
  });
});

describe("Context", () => {
  test.each([
    ["", undefined],
    ["  ", undefined],
    ["lake", ["lake"]],
    [' Samples."samples.dremio.com" ', ["Samples", "samples.dremio.com"]],
    ['"a""b".c d', ['a"b', "c d"]],
  ])("%j is %j", (database, names) => {
    expect(read({ database }).context).toEqual(names as string[]);
  });

  test.each(['"open', "a..b", ".a", "a.", 'a"b', '""', "a.\u0000", Array(17).fill("a").join(".")])(
    "%j is refused, and not repeated",
    (database) => {
      expect(refusal({ database })).toBe(
        'Context must be 1 to 16 names joined by dots; a name with a dot or a quote in it stands in double quotes, such as Samples."samples.dremio.com". Nothing was sent.',
      );
    },
  );
});

describe("the TLS settings", () => {
  test("each mode states its verification, against the host's name without the root's dot", () => {
    expect(read({}, { mode: "disable" }).tls).toBeNull();
    expect(read({ host }, { mode: "require" }).tls?.rejectUnauthorized).toBe(false);
    for (const mode of ["verify-system", "verify-ca", "verify-full"] as const) {
      expect(read({ host: `${host}.` }, { mode }).tls).toEqual({ rejectUnauthorized: true, identity: host });
    }
    expect(read({ host: "[::1]" }, VERIFIED).tls?.identity).toBe("::1");
    // Settings that say themselves whether the certificate is checked are taken at their word.
    expect(read({ host }, { mode: "require", rejectUnauthorized: true }).tls?.rejectUnauthorized).toBe(true);
    expect(read({ host }, { mode: "verify-full", rejectUnauthorized: false }).tls?.rejectUnauthorized).toBe(false);
  });

  test("an authority and a client pair are handed on, and half a pair or another mode is refused", () => {
    const { tls } = read({ host }, { mode: "verify-ca", caCert: "CA", clientCert: "CERT", clientKey: "KEY" });
    expect(tls).toMatchObject({ ca: Buffer.from("CA"), cert: Buffer.from("CERT"), key: Buffer.from("KEY") });
    expect(refusal({ host }, { mode: "verify-ca", clientCert: "CERT", clientKey: "" })).toContain("both or neither");
    expect(refusal({ host }, { mode: "other" as never })).toContain("Invalid ssl.mode");
  });
});
