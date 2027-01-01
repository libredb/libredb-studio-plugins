/** What a connection is refused for before any socket, and what its fields come to. */
import { describe, expect, test } from "bun:test";
import type { TlsSettings, TunnelFarEnd } from "@libredb/provider-sdk/calls";
import manifest from "../../libredb-provider.json" with { type: "json" };
import { readConnectionOptions } from "../../src/connection-options";
import { VictoriaLogsError } from "../../src/errors";
import { BASIC, PASSWORD, TOKEN, USER, USER_FIELDS } from "../helpers/credentials";

type Fields = Readonly<Record<string, string | number | boolean>>;

const read = (connection: Fields, tls?: TlsSettings, tunnelFarEnd?: TunnelFarEnd) =>
  readConnectionOptions({ connection: { host: "localhost", ...connection }, tls, tunnelFarEnd });

function refusal(...args: Parameters<typeof read>): string {
  try {
    read(...args);
  } catch (error) {
    if (!(error instanceof VictoriaLogsError)) throw error;
    expect(error.kind).toBe("config");
    return error.message;
  }
  throw new Error("nothing was refused");
}

const rule = (name: string) => {
  const found = manifest.engines[0]?.connection.fieldRules.find(({ field }) => field === name);
  return found?.format as { readonly pattern: { readonly source: string }; readonly sentence: string };
};

test("a host alone is a server without sign-in and tenant, on 9428 with nothing before the API's path", () => {
  expect(read({})).toEqual({
    origin: { scheme: "http", host: "localhost", port: 9428 },
    tls: null,
    basePath: "",
    tenant: undefined,
    authorization: undefined,
    secretForms: [],
    withheld: [],
  });
});

describe("the sign-in", () => {
  test("with a user name is Basic over the UTF-8 of both, and its forms are what a server's text is searched for", () => {
    const { authorization, secretForms, withheld } = read(USER_FIELDS);
    expect(authorization).toBe(`Basic ${BASIC}`);
    expect(secretForms).toContain(PASSWORD);
    expect(secretForms).toContain(BASIC);
    expect(secretForms).not.toContain(USER);
    expect(withheld).toEqual([BASIC, PASSWORD]);
    const unicode = read({ user: "ay\u015fe", password: "\u015fifre:x" }).authorization?.slice(6) ?? "";
    expect(Buffer.from(unicode, "base64").toString("utf8")).toBe("ay\u015fe:\u015fifre:x");
  });

  test.each([
    ["aB3<dEf6>gH&9j", ["aB3\\u003cdEf6>gH&9j", "aB3\\\\u003cdEf6>gH&9j"]],
    ["it's \u00fcmlaut9", ["it\\u0027s \u00fcmlaut9", "it\\\\u0027s \u00fcmlaut9"]],
    ['a "quoted" word', [1, 3, 7].map((count) => `a ${"\\".repeat(count)}"quoted${"\\".repeat(count)}" word`)],
    ["back\\slash-12", [2, 4, 8].map((count) => `back${"\\".repeat(count)}slash-12`)],
  ])(
    "%j is looked for as the server writes it in a field, in a stream and in a packed field too",
    (password, written) => {
      const { withheld } = read({ user: "a", password });
      expect(withheld.slice(1)).toEqual([password, ...written]);
    },
  );

  test("without a user name is the bearer token as it was typed", () => {
    const { authorization, secretForms, withheld } = read({ password: TOKEN });
    expect(authorization).toBe(`Bearer ${TOKEN}`);
    expect(secretForms).toContain(TOKEN);
    expect(withheld).toEqual([TOKEN]);
  });

  test("a short password is looked for in no answer, since any line may hold the word", () => {
    const { withheld } = read({ user: "a", password: "password" });
    expect(withheld).toEqual([Buffer.from("a:password").toString("base64")]);
    expect(read({ user: "a", password: 'quoted"password' }).withheld).toEqual([
      Buffer.from('a:quoted"password').toString("base64"),
      ...[0, 1, 3, 7].map((count) => `quoted${"\\".repeat(count)}"password`),
    ]);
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

describe("the tenant", () => {
  const SAID =
    "Tenant takes an account, or an account and a project such as 7:2, each a whole number up to 4294967295. Nothing was sent.";

  test("the dialog says the reader's sentence", () => {
    expect(rule("tenant").sentence).toBe(SAID);
  });

  test.each([
    ["0", "0", "0"],
    ["7", "7", "0"],
    ["7:2", "7", "2"],
    ["4294967295:0", "4294967295", "0"],
    ["0:4294967295", "0", "4294967295"],
  ])("%s is the account %s and the project %s", (tenant, account, project) => {
    expect(new RegExp(rule("tenant").pattern.source).test(tenant)).toBeTrue();
    expect(read({ tenant }).tenant).toEqual({ account, project });
  });

  test.each([
    "-1",
    "7:",
    ":2",
    "07",
    "7:02",
    "7:2:1",
    "a",
    "7 ",
    "7\n",
    "7\r\nx-other: 1",
    "1e3",
    "12345678901",
    "\u0667",
  ])("%j is refused as the dialog refuses it", (tenant) => {
    expect(new RegExp(rule("tenant").pattern.source).test(tenant)).toBeFalse();
    expect(refusal({ tenant })).toBe(SAID);
  });

  test.each(["4294967296", "9999999999", "7:4294967296"])(
    "%s, which is too large a number, is refused too",
    (tenant) => {
      expect(refusal({ tenant })).toBe(SAID);
    },
  );
});

describe("the path prefix", () => {
  const PREFIXES = [
    "/logs",
    "/logs/",
    "/a/b.c",
    "/",
    "logs",
    "/a b",
    "/../x",
    "/./x",
    "/a//b",
    "/a%2f",
    "/a?b",
    "/a#b",
  ];
  test.each(PREFIXES)("%j is taken or refused as the dialog does, in the same words", (apiPath) => {
    if (new RegExp(rule("apiPath").pattern.source).test(apiPath)) {
      expect(read({ apiPath }).basePath).toBe(apiPath.replace(/\/$/, ""));
    } else expect(refusal({ apiPath })).toBe(rule("apiPath").sentence);
  });

  test.each(["/preselect", "/select/logs", "/logsql"])("%s is another path", (apiPath) => {
    expect(read({ apiPath }).basePath).toBe(apiPath);
  });

  test.each(["/logs/select", "/select", "/select/", "/logs/select/logsql"])(
    "%s names the API's own part",
    (apiPath) => {
      expect(refusal({ apiPath })).toBe(
        "Path prefix takes what stands before /select: leave that part out. Nothing was sent.",
      );
    },
  );
});

describe.each([
  ["a password", USER_FIELDS],
  ["a token", { password: TOKEN }],
])("%s without TLS", (_what, fields: Fields) => {
  const host = "logs.example";

  test("goes to this machine, through a tunnel or with consent alone", () => {
    expect(refusal({ host, ...fields })).toStartWith("The password or token would cross the network without TLS");
    expect(refusal({ host, ...fields }, { mode: "disable" })).toContain("without TLS");
    expect(read({ host: "127.0.0.1", ...fields }).tls).toBeNull();
    expect(read({ host, ...fields, allowInsecureAuth: true }).origin.scheme).toBe("http");
    expect(read({ host: "127.0.0.1", port: 41_000, ...fields }, undefined, { host, port: 9428 }).tls).toBeNull();
    expect(read({ host, ...fields }, { mode: "require" }).origin.scheme).toBe("https");
  });
});

test("without a password the plain address is no question", () => {
  expect(read({ host: "logs.example", tenant: "7" }).origin.scheme).toBe("http");
});

describe("the TLS settings", () => {
  const host = "logs.example";

  test("each mode states its verification, against the far end's name without the root's dot", () => {
    expect(read({ host }, { mode: "require" }).tls?.rejectUnauthorized).toBe(false);
    for (const mode of ["verify-system", "verify-ca", "verify-full"] as const) {
      expect(read({ host: `${host}.` }, { mode }).tls).toEqual({ rejectUnauthorized: true, identity: host });
    }
    const tunnelled = read({ host: "127.0.0.1", port: 41_000 }, { mode: "verify-full" }, { host, port: 9428 });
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
