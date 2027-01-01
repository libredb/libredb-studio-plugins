/** What a connection is refused for before any socket, and what its fields come to. */
import { describe, expect, test } from "bun:test";
import type { TlsSettings, TunnelFarEnd } from "@libredb/provider-sdk/calls";
import { readConnectionOptions } from "../../src/connection-options";
import { TypesenseError } from "../../src/errors";
import { KEY, SIGN_IN } from "../helpers/credentials";

type Fields = Readonly<Record<string, string | number | boolean>>;

const read = (connection: Fields, tls?: TlsSettings, tunnelFarEnd?: TunnelFarEnd) =>
  readConnectionOptions({ connection: { host: "localhost", ...connection }, tls, tunnelFarEnd });

function refusal(...args: Parameters<typeof read>): string {
  try {
    read(...args);
  } catch (error) {
    if (!(error instanceof TypesenseError)) throw error;
    expect(error.kind).toBe("config");
    return error.message;
  }
  throw new Error("nothing was refused");
}

test("a host alone is a server without a key, on 8108", () => {
  expect(read({})).toEqual({
    origin: { scheme: "http", host: "localhost", port: 8108 },
    tls: null,
    key: "",
    collection: undefined,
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

  test.each(["a b", "a\nb", "a\u0000", "\u015fifre", " key", "key\u007f", "x".repeat(4_097)])(
    "%j is no header's",
    (password) => {
      expect(refusal({ password })).toBe(
        "API key takes up to 4,096 printable characters without a blank. Nothing was sent.",
      );
    },
  );
});

describe("the collection a key is tried on", () => {
  test("is a name, and none where the field is empty", () => {
    expect(read({ collection: "orders" }).collection).toBe("orders");
    expect(read({ collection: "" }).collection).toBeUndefined();
    expect(read({ collection: "x".repeat(512) }).collection).toHaveLength(512);
    expect(refusal({ collection: "x".repeat(513) })).toBe(
      "Collection takes one name of at most 512 characters. Nothing was sent.",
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
    expect(read({ host: "127.0.0.1", port: 41_000, ...SIGN_IN }, undefined, { host, port: 8108 }).tls).toBeNull();
    expect(read({ host, ...SIGN_IN }, { mode: "require" }).origin.scheme).toBe("https");
  });

  test("is no question where there is none", () => {
    expect(read({ host }).origin).toEqual({ scheme: "http", host, port: 8108 });
  });
});

describe("the TLS settings", () => {
  const host = "search.example";

  test("each mode states its verification, against the far end's name without the root's dot", () => {
    expect(read({ host }, { mode: "require" }).tls?.rejectUnauthorized).toBe(false);
    for (const mode of ["verify-system", "verify-ca", "verify-full"] as const) {
      expect(read({ host: `${host}.` }, { mode }).tls).toEqual({ rejectUnauthorized: true, identity: host });
    }
    const tunnelled = read({ host: "127.0.0.1", port: 41_000 }, { mode: "verify-full" }, { host, port: 8108 });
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

describe("a scoped key", () => {
  /** As a client library makes one: the digest, the first characters of its parent, and its own parameters. */
  const scoped = (own: object) => Buffer.from(`${"d".repeat(43)}=pare${JSON.stringify(own)}`).toString("base64");
  const open = (password: string) =>
    readConnectionOptions({ connection: { host: "localhost", password } as never }).key;

  test("that lets the server send a search to another service's model is refused, since its own word comes last", () => {
    for (const tries of [2, 1, "2", null]) {
      expect(() => open(scoped({ filter_by: "a:1", remote_embedding_num_tries: tries }))).toThrow(
        "This API key itself sets remote_embedding_num_tries",
      );
    }
  });

  test("that sets what each search here sets to read page by page is refused, and named", () => {
    for (const own of [
      { limit: 3 },
      { per_page: "3" },
      { page: 2 },
      { offset: 0 },
      { group_by: "n" },
      { preset: "p" },
    ]) {
      const [name] = Object.keys(own);
      expect(() => open(scoped({ filter_by: "a:1", ...own }))).toThrow(
        `This API key itself sets ${name}, and the server puts that over what each search here asks for.`,
      );
    }
  });

  test("that has its searches counted is refused, since the server would write their text down", () => {
    for (const counted of [true, "true", 1]) {
      expect(() => open(scoped({ filter_by: "a:1", enable_analytics: counted }))).toThrow(
        "This API key itself sets enable_analytics, and the server puts that over what each search here asks for.",
      );
    }
  });

  test("with other parameters, or with none of these tries, is taken as it is", () => {
    for (const own of [
      {},
      { filter_by: "a:1", limit_hits: 9 },
      { remote_embedding_num_tries: 0 },
      { enable_analytics: false },
      { enable_analytics: "false" },
    ]) {
      expect(open(scoped(own))).toBe(scoped(own));
    }
    expect(open("an-ordinary-key-of-more-than-48-characters-which-is-no-json")).toContain("ordinary");
  });
});
