/** What a connection is refused for before any socket, and what its fields come to. */
import { describe, expect, test } from "bun:test";
import type { TlsSettings, TunnelFarEnd } from "@libredb/provider-sdk/calls";
import { readConnectionOptions } from "../../src/connection-options";
import { ActivemqError } from "../../src/errors";
import { PRODUCTS } from "../../src/product";
import { BASIC, PASSWORD, USER, USER_FIELDS } from "../helpers/credentials";

type Fields = Readonly<Record<string, string | number | boolean>>;

const read = (connection: Fields, tls?: TlsSettings, tunnelFarEnd?: TunnelFarEnd) =>
  readConnectionOptions({ connection: { host: "localhost", ...connection }, tls, tunnelFarEnd }, PRODUCTS.artemis);

function refusal(...args: Parameters<typeof read>): string {
  try {
    read(...args);
  } catch (error) {
    if (!(error instanceof ActivemqError)) throw error;
    expect(error.kind).toBe("config");
    return error.message;
  }
  throw new Error("nothing was refused");
}

test("a host with a sign-in is a broker on 8161, with the product's own path and origin", () => {
  expect(read(USER_FIELDS)).toMatchObject({
    origin: { scheme: "http", host: "localhost", port: 8161 },
    tls: null,
    bridgePath: "/console/jolokia",
    sentOrigin: "http://localhost:8161",
    password: PASSWORD,
  });
});

test("the account is the broker, its path and the user, the far end's through a tunnel", () => {
  const { account } = read({ ...USER_FIELDS, host: "127.0.0.1", port: 41_000 }, undefined, {
    host: "mq.example",
    port: 8161,
  });
  expect(JSON.parse(account)).toEqual(["mq.example", 8161, "/console/jolokia", USER]);
  expect(read({ ...USER_FIELDS, host: "mq.example." }, { mode: "require" }).account).toBe(account);
});

const base64 = (text: string) => Buffer.from(text, "utf8").toString("base64");

describe("the sign-in", () => {
  test("with a user name is Basic over the UTF-8 of both, and its forms are what a server's text is searched for", () => {
    const { authorization, secretForms, withheld } = read(USER_FIELDS);
    expect(authorization).toBe(`Basic ${BASIC}`);
    expect(secretForms).toContain(PASSWORD);
    expect(secretForms).toContain(BASIC);
    expect(secretForms).not.toContain(USER);
    expect(withheld).toEqual([BASIC, PASSWORD]);
    const unicode = read({ user: "ay\u015fe", password: "\u015fifre:x" }).authorization.slice(6);
    expect(Buffer.from(unicode, "base64").toString("utf8")).toBe("ay\u015fe:\u015fifre:x");
  });

  test("is looked for as it is, as JSON writes it, and as JSON inside of JSON does", () => {
    const password = 'pa"ss\\<1>word';
    const { withheld } = read({ user: "a", password });
    const once = JSON.stringify({ a: password });
    for (const text of [password, once, JSON.stringify({ a: once })]) {
      expect(withheld.filter((form) => text.includes(form)).length).toBeGreaterThan(0);
    }
    expect(withheld).toHaveLength(4);
  });

  test("a short password is looked for in no answer, since any message may hold the word", () => {
    expect(read({ user: "a", password: "password" }).withheld).toEqual([base64("a:password")]);
  });

  test("is refused where there is none, or a header could not carry it, and a refusal repeats no value", () => {
    for (const fields of [{}, { user: USER }, { password: PASSWORD }] as Record<string, string>[]) {
      expect(refusal(fields)).toBe("Apache Artemis needs a user and a password. Nothing was sent.");
    }
    for (const user of ["a:b", "a\nb", "a\u0000"]) {
      const said = refusal({ user, password: PASSWORD });
      expect(said).toStartWith("User must not hold a colon");
      expect(said).not.toContain(user);
      expect(said).not.toContain(PASSWORD);
    }
  });
});

test("the path is taken whole, without a slash at its end", () => {
  expect(read({ ...USER_FIELDS, apiPath: "/mq/console/jolokia/" }).bridgePath).toBe("/mq/console/jolokia");
});

test("a password without TLS goes to this machine, through a tunnel or with consent alone", () => {
  const host = "mq.example";
  const fields = USER_FIELDS;
  expect(refusal({ host, ...fields })).toStartWith("The password would cross the network without TLS");
  expect(refusal({ host, ...fields }, { mode: "disable" })).toContain("without TLS");
  expect(read({ host: "127.0.0.1", ...fields }).tls).toBeNull();
  expect(read({ host, ...fields, allowInsecureAuth: true }).origin.scheme).toBe("http");
  expect(read({ host: "127.0.0.1", port: 41_000, ...fields }, undefined, { host, port: 8161 }).tls).toBeNull();
  expect(read({ host, ...fields }, { mode: "require" }).origin.scheme).toBe("https");
});

describe("the TLS settings", () => {
  const host = "mq.example";

  test("each mode states its verification, against the far end's name without the root's dot", () => {
    expect(read({ ...USER_FIELDS, host }, { mode: "require" }).tls?.rejectUnauthorized).toBe(false);
    for (const mode of ["verify-system", "verify-ca", "verify-full"] as const) {
      expect(read({ ...USER_FIELDS, host: `${host}.` }, { mode }).tls).toEqual({
        rejectUnauthorized: true,
        identity: host,
      });
    }
    const tunnelled = read(
      { ...USER_FIELDS, host: "127.0.0.1", port: 41_000 },
      { mode: "verify-full" },
      { host, port: 8161 },
    );
    expect(tunnelled).toMatchObject({ origin: { host: "127.0.0.1", port: 41_000 }, tls: { identity: host } });
    expect(read({ ...USER_FIELDS, host: "[::1]" }, { mode: "verify-full" }).tls?.identity).toBe("::1");
  });

  test("an authority and a client pair are handed on, and half a pair or another mode is refused", () => {
    const { tls } = read(
      { ...USER_FIELDS, host },
      { mode: "verify-ca", caCert: "CA", clientCert: "CERT", clientKey: "KEY" },
    );
    expect(tls).toMatchObject({ ca: Buffer.from("CA"), cert: Buffer.from("CERT"), key: Buffer.from("KEY") });
    expect(refusal({ ...USER_FIELDS, host }, { mode: "verify-ca", clientCert: "CERT", clientKey: "" })).toContain(
      "both or neither",
    );
    expect(refusal({ ...USER_FIELDS, host }, { mode: "other" as never })).toContain("Invalid ssl.mode");
  });
});

test("a host that rewrites the address is refused", () => {
  expect(refusal({ ...USER_FIELDS, host: "localhost/x" })).toContain("Invalid host");
  expect(refusal({ ...USER_FIELDS, host: "" })).toContain("Invalid host");
});
