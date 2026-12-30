/** The endpoint from the connection's fields: what is refused before a socket is opened, and what each field becomes. */
import { describe, expect, test } from "bun:test";
import { charsetOf } from "../../src/charset";
import { type ConnectionInput, displayed, readConnectionOptions } from "../../src/connection-options";
import { CubridError } from "../../src/errors";
import { endpointAt, PASSWORD } from "../helpers/endpoint";

const read = (connection: ConnectionInput["connection"], rest: Partial<ConnectionInput> = {}) =>
  endpointAt(33_000, connection, rest);

const refusal = (connection: ConnectionInput["connection"], rest?: Partial<ConnectionInput>): string => {
  try {
    read(connection, rest);
    return "read";
  } catch (error) {
    if (error instanceof CubridError && error.kind === "config") return error.message;
    throw error;
  }
};

describe("the endpoint", () => {
  test("is the fields, port 33000 and utf-8 where none is set, and an empty password", () => {
    const connection = { host: "127.0.0.1", database: "demodb", user: "dba" };
    expect(readConnectionOptions({ connection })).toEqual({
      host: "127.0.0.1",
      port: 33_000,
      database: "demodb",
      user: "dba",
      password: "",
      charset: charsetOf("utf-8"),
      tls: null,
      tunnelled: false,
    });
    expect(read({ textEncoding: "euc-kr" }).charset.name).toBe("euc-kr");
    expect(read({ textEncoding: "" }).charset.name).toBe("utf-8");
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

  test("takes a password of 31 bytes, counted in the encoding of the connection", () => {
    expect(read({ password: "x".repeat(31) }).password).toHaveLength(31);
    expect(read({ password: "é".repeat(31), textEncoding: "iso-8859-1" }).password).toHaveLength(31);
    expect(refusal({ password: "é".repeat(16) })).toBe("CUBRID passwords have at most 31 bytes. Nothing was sent.");
  });
});

test("a field that is missing, of another type, too long or with a control character is refused, and no value is repeated", () => {
  const long = "x".repeat(32);
  const cases: readonly (readonly [string, ConnectionInput["connection"], Partial<ConnectionInput>?])[] = [
    ["Host is required.", { host: "" }],
    ["Database and User are required.", { user: "" }],
    ["Database and User are required.", { database: "" }],
    ["User must be text.", { user: 5 }],
    ["User is longer than 31 bytes.", { user: long }],
    ["Database is longer than 31 bytes.", { database: long }],
    ["CUBRID passwords have at most 31 bytes.", { password: long }],
    ["Database may not contain a control character.", { database: "a\nsecret" }],
    ["User may not contain a control character.", { user: "a\u0000b" }],
    ["Password may not contain a control character.", { password: "se\u0000cret" }],
    ["Database takes a name without a host: the server's address goes into Host.", { database: "demodb@secret" }],
    ["Password holds a character that iso-8859-1 does not have.", { password: "가", textEncoding: "iso-8859-1" }],
    ["Text encoding is one of utf-8, iso-8859-1 and euc-kr.", { textEncoding: "secret" }],
    ["Text encoding is one of utf-8, iso-8859-1 and euc-kr.", { textEncoding: 5 }],
    ['"Send the password without TLS" must be true or false.', { allowInsecureAuth: "yes" }],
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
  expect(refusal({ host: "db.example" })).toStartWith("This connection would send its password without TLS");
  expect(refusal({ host: "db.example", password: "" })).toStartWith("This connection would send its password");
  expect(refusal({ host: "db.example", allowInsecureAuth: true })).toBe("read");
  expect(refusal({ host: "db.example" }, { tls: { mode: "require" } })).toBe("read");
  expect(refusal({}, { tunnelFarEnd: { host: "db.example", port: 33_000 } })).toBe("read");
  expect(read({}).password).toBe(PASSWORD);
});
