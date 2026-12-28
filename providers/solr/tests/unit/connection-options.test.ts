/** What a connection is refused for before any socket, and what its fields come to. */
import { describe, expect, test } from "bun:test";
import type { TlsSettings, TunnelFarEnd } from "@libredb/provider-sdk/calls";
import manifest from "../../libredb-provider.json" with { type: "json" };
import { readConnectionOptions } from "../../src/connection-options";
import { SolrError } from "../../src/errors";
import { BASIC, PASSWORD, USER, USER_FIELDS } from "../helpers/credentials";

type Fields = Readonly<Record<string, string | number | boolean>>;

const read = (connection: Fields, tls?: TlsSettings, tunnelFarEnd?: TunnelFarEnd) =>
  readConnectionOptions({ connection: { host: "localhost", ...connection }, tls, tunnelFarEnd });

function refusal(...args: Parameters<typeof read>): string {
  try {
    read(...args);
  } catch (error) {
    if (!(error instanceof SolrError)) throw error;
    expect(error.kind).toBe("config");
    return error.message;
  }
  throw new Error("nothing was refused");
}

test("a host alone is a server without sign-in, on 8983 under /solr", () => {
  expect(read({})).toEqual({
    origin: { scheme: "http", host: "localhost", port: 8983 },
    tls: null,
    basePath: "/solr",
    authorization: undefined,
    secretForms: [],
  });
});

describe("the sign-in", () => {
  test("is Basic over the UTF-8 of both, and its forms are what a server's text is searched for", () => {
    const { authorization, secretForms } = read(USER_FIELDS);
    expect(authorization).toBe(`Basic ${BASIC}`);
    expect(secretForms).toContain(PASSWORD);
    expect(secretForms).toContain(BASIC);
    expect(secretForms).not.toContain(USER);
    const unicode = read({ user: "ay\u015fe", password: "\u015fifre:x" }).authorization?.slice(6) ?? "";
    expect(Buffer.from(unicode, "base64").toString("utf8")).toBe("ay\u015fe:\u015fifre:x");
  });

  test("takes both or neither, and a refusal repeats no value", () => {
    expect(refusal({ user: USER })).toBe("Password is required with a user name. Nothing was sent.");
    expect(refusal({ password: PASSWORD })).toBe("User is required with a password. Nothing was sent.");
    for (const user of ["a:b", "a\nb", "a\u0000"]) {
      const said = refusal({ user, password: PASSWORD });
      expect(said).toStartWith("User must not hold a colon");
      expect(said).not.toContain(user);
      expect(said).not.toContain(PASSWORD);
    }
  });
});

describe("the path prefix", () => {
  const rule = manifest.engines[0]?.connection.fieldRules.find(({ field }) => field === "apiPath");

  test.each([
    "",
    "/solr",
    "/solr/",
    "/a/b.c",
    "/search~1",
    "/",
    "solr",
    "/a b",
    "/../x",
    "/./x",
    "/a//b",
    "/a%2f",
    "/a?b",
    "/a#b",
  ])("%j is taken or refused as the dialog does, in the same words", (apiPath) => {
    const form = rule?.format as { readonly pattern: { readonly source: string }; readonly sentence: string };
    if (apiPath === "" || new RegExp(form.pattern.source).test(apiPath)) {
      expect(read({ apiPath }).basePath).toBe(apiPath === "" ? "/solr" : apiPath.replace(/\/$/, ""));
    } else expect(refusal({ apiPath })).toBe(form.sentence);
  });
});

describe("a password without TLS", () => {
  const host = "search.example";

  test("goes to this machine, through a tunnel or with consent alone", () => {
    expect(refusal({ host, ...USER_FIELDS })).toStartWith("The password would cross the network without TLS");
    expect(refusal({ host, ...USER_FIELDS }, { mode: "disable" })).toContain("without TLS");
    expect(read({ host: "127.0.0.1", ...USER_FIELDS }).tls).toBeNull();
    expect(read({ host, ...USER_FIELDS, allowInsecureAuth: true }).origin.scheme).toBe("http");
    expect(read({ host: "127.0.0.1", port: 41_000, ...USER_FIELDS }, undefined, { host, port: 8983 }).tls).toBeNull();
    expect(read({ host, ...USER_FIELDS }, { mode: "require" }).origin.scheme).toBe("https");
  });

  test("is no question where there is none", () => {
    expect(read({ host }).origin).toEqual({ scheme: "http", host, port: 8983 });
  });
});

describe("the TLS settings", () => {
  const host = "search.example";

  test("each mode states its verification, against the far end's name without the root's dot", () => {
    expect(read({ host }, { mode: "require" }).tls?.rejectUnauthorized).toBe(false);
    for (const mode of ["verify-system", "verify-ca", "verify-full"] as const) {
      expect(read({ host: `${host}.` }, { mode }).tls).toEqual({ rejectUnauthorized: true, identity: host });
    }
    const tunnelled = read({ host: "127.0.0.1", port: 41_000 }, { mode: "verify-full" }, { host, port: 8983 });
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
