/** What a connection is refused for before any socket, and what its fields come to. */
import { describe, expect, test } from "bun:test";
import type { TlsSettings, TunnelFarEnd } from "@libredb/provider-sdk/calls";
import manifest from "../../libredb-provider.json" with { type: "json" };
import { readConnectionOptions } from "../../src/connection-options";
import { SparqlError } from "../../src/errors";
import { BASIC, PASSWORD, TOKEN, USER, USER_FIELDS } from "../helpers/credentials";

type Fields = Readonly<Record<string, string | number | boolean>>;

const read = (connection: Fields, tls?: TlsSettings, tunnelFarEnd?: TunnelFarEnd) =>
  readConnectionOptions({ connection: { host: "localhost", apiPath: "/ds/query", ...connection }, tls, tunnelFarEnd });

function refusal(...args: Parameters<typeof read>): string {
  try {
    read(...args);
  } catch (error) {
    if (!(error instanceof SparqlError)) throw error;
    expect(error.kind).toBe("config");
    return error.message;
  }
  throw new Error("nothing was refused");
}

test("a host and a path are a server without sign-in, on 3030", () => {
  expect(read({})).toEqual({
    origin: { scheme: "http", host: "localhost", port: 3030 },
    tls: null,
    path: "/ds/query",
    parameters: {},
    authorization: undefined,
    secretForms: [],
  });
});

describe("the sign-in", () => {
  test("with a user name is Basic over the UTF-8 of both, and its forms are what a server's text is searched for", () => {
    const { authorization, secretForms } = read(USER_FIELDS);
    expect(authorization).toBe(`Basic ${BASIC}`);
    expect(secretForms).toContain(PASSWORD);
    expect(secretForms).toContain(BASIC);
    expect(secretForms).not.toContain(USER);
    const unicode = read({ user: "ay\u015fe", password: "\u015fifre:x" }).authorization?.slice(6) ?? "";
    expect(Buffer.from(unicode, "base64").toString("utf8")).toBe("ay\u015fe:\u015fifre:x");
  });

  test("without a user name is the bearer token as it was typed", () => {
    const { authorization, secretForms } = read({ password: TOKEN });
    expect(authorization).toBe(`Bearer ${TOKEN}`);
    expect(secretForms).toContain(TOKEN);
  });

  test("is refused where a header could not carry it, and a refusal repeats no value", () => {
    expect(refusal({ user: USER })).toBe("Password is required with a user name. Nothing was sent.");
    for (const user of ["a:b", "a\nb", "a\u0000"]) {
      const said = refusal({ user, password: PASSWORD });
      expect(said).toStartWith("User must not hold a colon");
      expect(said).not.toContain(user);
      expect(said).not.toContain(PASSWORD);
    }
    for (const password of ["Bearer abc", "a b", "a\nb", "\u015fifre", "a,b"]) {
      expect(refusal({ password })).toBe(
        "Password or token holds a character a bearer token cannot carry: write User too, or paste the token alone. Nothing was sent.",
      );
    }
  });
});

describe("the query path", () => {
  const format = manifest.engines[0]?.connection.fieldRules.find(({ field }) => field === "apiPath")?.format as {
    readonly pattern: { readonly source: string };
    readonly sentence: string;
  };
  const dialog = new RegExp(format.pattern.source);

  test.each([
    ["/", "/", {}],
    ["/ds/query", "/ds/query", {}],
    ["/rdf4j-server/repositories/kb", "/rdf4j-server/repositories/kb", {}],
    ["/sparql/", "/sparql/", {}],
    ["/a..b/.c", "/a..b/.c", {}],
    ["/sparql?timeout=30", "/sparql", { timeout: "30" }],
    ["/?timeout=30s", "/", { timeout: "30s" }],
    ["/r/kb?infer=false&timeout=5000ms", "/r/kb", { infer: "false", timeout: "5000ms" }],
  ])("%s goes out as it stands, its parameters apart", (apiPath, path, parameters) => {
    expect(dialog.test(apiPath)).toBeTrue();
    const options = read({ apiPath });
    expect({ path: options.path, parameters: { ...options.parameters } }).toEqual({ path, parameters });
  });

  test.each([
    ...[
      "ds/query",
      "//x",
      "/a//b",
      "/../x",
      "/a/..",
      "/a/.?infer=true",
      "/a?x=1",
      "/a?timeout=",
      "/a?",
      "/a#b",
      "/a b",
    ],
    ...[
      "/a%2Fb",
      "/a?infer=true&infer=true&infer=true",
      "/a\n",
      "/a?timeout=5m",
      "/a?timeout=5&",
      "/a?query=x",
      "/a\\b",
    ],
    ...["/a?infer=yes", "/\u00e9", "https://example.org/a"],
  ])("%j is refused as the dialog refuses it", (apiPath) => {
    expect(dialog.test(apiPath)).toBeFalse();
    expect(refusal({ apiPath })).toBe(format.sentence);
  });

  test("with a name twice is refused too, and an empty one says what to write", () => {
    expect(refusal({ apiPath: "/a?timeout=5&timeout=6" })).toBe(format.sentence);
    expect(refusal({ apiPath: "" })).toBe(
      "Query path is required: the path of the query endpoint, such as /ds/query. Nothing was sent.",
    );
  });

  test("is read in a time that grows with its length alone", () => {
    const started = performance.now();
    for (const apiPath of [`/${"a.".repeat(50_000)}%`, `${"/a".repeat(50_000)}%`]) refusal({ apiPath });
    expect(performance.now() - started).toBeLessThan(1_000);
  });
});

describe("a password without TLS", () => {
  const SAID = "The password or token would cross the network without TLS to a host that is not this machine.";

  test("goes to this machine, through a tunnel, over TLS and with consent alone", () => {
    expect(refusal({ host: "kb.example.org", ...USER_FIELDS })).toStartWith(SAID);
    expect(refusal({ host: "kb.example.org", password: TOKEN }, { mode: "disable" })).toStartWith(SAID);
    expect(read({ host: "127.0.0.1", ...USER_FIELDS }).tls).toBeNull();
    expect(read({ host: "kb.example.org" }).tls).toBeNull();
    expect(read({ host: "kb.example.org", ...USER_FIELDS, allowInsecureAuth: true }).tls).toBeNull();
    expect(read({ ...USER_FIELDS }, undefined, { host: "kb.example.org", port: 3030 }).tls).toBeNull();
    expect(read({ host: "kb.example.org", ...USER_FIELDS }, { mode: "verify-full" }).origin.scheme).toBe("https");
  });
});

describe("TLS", () => {
  test.each([
    ["require", false],
    ["verify-system", true],
    ["verify-ca", true],
    ["verify-full", true],
  ] as const)("%s checks the certificate: %s", (mode, rejectUnauthorized) => {
    expect(read({ host: "kb.example.org" }, { mode }).tls).toEqual({ rejectUnauthorized, identity: "kb.example.org" });
  });

  test("holds the certificate to the far end of a tunnel, without the root's dot and an address without brackets", () => {
    const identity = (host: string) => read({}, { mode: "verify-full" }, { host, port: 443 }).tls?.identity;
    expect(identity("kb.example.org.")).toBe("kb.example.org");
    expect(identity("[2001:db8::1]")).toBe("2001:db8::1");
  });

  test("takes its material as it is given, and refuses half of a pair and a mode that is none", () => {
    const { tls } = read({}, { mode: "verify-ca", caCert: "CA", clientCert: "CERT", clientKey: "KEY" });
    expect([tls?.ca, tls?.cert, tls?.key].map(String)).toEqual(["CA", "CERT", "KEY"]);
    expect(refusal({}, { mode: "verify-ca", clientCert: "CERT", clientKey: "" })).toContain("give both or neither");
    expect(refusal({}, { mode: "prefer" as never })).toStartWith("Invalid ssl.mode");
  });
});
