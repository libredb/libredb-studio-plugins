/** The endpoint from the connection's fields: what is refused before a socket is opened, and what each field becomes. */
import { describe, expect, test } from "bun:test";
import { type ConnectionInput, displayed, readConnectionOptions } from "../../src/connection-options";
import { HanaError } from "../../src/errors";
import { endpointAt, PASSWORD } from "../helpers/endpoint";

const read = (connection: ConnectionInput["connection"], rest: Partial<ConnectionInput> = {}) =>
  endpointAt(39_041, connection, rest);

const refusal = (connection: ConnectionInput["connection"], rest?: Partial<ConnectionInput>): string => {
  try {
    read(connection, rest);
    return "read";
  } catch (error) {
    if (error instanceof HanaError && error.kind === "config") return error.message;
    throw error;
  }
};

describe("the endpoint", () => {
  test("is the fields, the port 30015 where none is set, and neither a database nor a schema where they are empty", () => {
    const connection = { host: "127.0.0.1", user: "ALICE", password: PASSWORD, database: "", schema: "" };
    expect(readConnectionOptions({ connection })).toEqual({
      host: "127.0.0.1",
      port: 30_015,
      user: "ALICE",
      password: PASSWORD,
      database: undefined,
      schema: undefined,
      tls: null,
      tunnelled: false,
    });
    expect(read({ database: "HXE", schema: "/BIC/x" })).toMatchObject({ database: "HXE", schema: "/BIC/x" });
    expect(read({ host: "[::1]" }).host).toBe("::1");
    expect([displayed("::1", 1), displayed("db", 2)]).toEqual(["[::1]:1", "db:2"]);
  });

  test("checks a certificate in every mode but require, against Host or the far end of the tunnel", () => {
    const mode = (name: string) => read({ host: "db.example" }, { tls: { mode: name as "require" } }).tls;
    expect(read({}, { tls: { mode: "disable" } }).tls).toBeNull();
    expect(mode("require")).toMatchObject({ rejectUnauthorized: false, identity: "db.example" });
    for (const name of ["verify-system", "verify-ca", "verify-full"]) {
      expect([name, mode(name)?.rejectUnauthorized]).toEqual([name, true]);
    }
    const through = { tls: { mode: "verify-full" }, tunnelFarEnd: { host: "far.example.", port: 1 } } as const;
    expect(read({}, through)).toMatchObject({ tunnelled: true, tls: { identity: "far.example" } });
    const material = { mode: "verify-ca", caCert: "CA", clientCert: "C", clientKey: "K" } as const;
    expect(read({}, { tls: material }).tls).toMatchObject({
      ca: Buffer.from("CA"),
      cert: Buffer.from("C"),
      key: Buffer.from("K"),
    });
  });
});

test("a field that is missing, of another type, too long or with a control character is refused, and no value is repeated", () => {
  const long = "x".repeat(128);
  const cases: readonly (readonly [string, ConnectionInput["connection"], Partial<ConnectionInput>?])[] = [
    ["Host is required.", { host: "" }],
    ["User and Password are required.", { user: "" }],
    ["User and Password are required.", { password: "" }],
    ["User must be text.", { user: 5 }],
    ["User is longer than 127 characters.", { user: long }],
    ["Database is longer than 127 characters.", { database: long }],
    ["Schema may not contain a control character.", { schema: "a\nsecret" }],
    ["Password is longer than 4096 bytes.", { password: "é".repeat(2_049) }],
    ["Password may not contain a NUL character.", { password: "se\0cret" }],
    ['"Connect without TLS" must be true or false.', { allowInsecureAuth: "yes" }],
    [
      "SSL mode is one of disable, require, verify-system, verify-ca and verify-full.",
      {},
      { tls: { mode: "x" as never } },
    ],
    [
      "A client certificate and its key go together: give both or neither.",
      {},
      { tls: { mode: "require", clientCert: "secret" } },
    ],
  ];
  for (const [sentence, connection, rest] of cases) {
    expect(refusal(connection, rest)).toBe(`${sentence} Nothing was sent.`);
  }
});

test("no TLS to another machine is refused without a tunnel or the reader's word", () => {
  expect(refusal({ host: "db.example" })).toStartWith("This connection would run without TLS");
  expect(refusal({ host: "db.example", allowInsecureAuth: true })).toBe("read");
  expect(refusal({ host: "db.example" }, { tls: { mode: "require" } })).toBe("read");
  expect(refusal({}, { tunnelFarEnd: { host: "db.example", port: 30_015 } })).toBe("read");
});
