/** The endpoint from the connection's fields: what is refused before a socket is opened, and what each field becomes. */
import { describe, expect, test } from "bun:test";
import { type ConnectionInput, displayed, readConnectionOptions } from "../../src/connection-options";
import { RedshiftError } from "../../src/errors";
import { endpointAt, PASSWORD } from "../helpers/endpoint";

const read = (connection: ConnectionInput["connection"], rest: Partial<ConnectionInput> = {}) =>
  endpointAt(5_440, connection, rest);

const refusal = (connection: ConnectionInput["connection"], rest?: Partial<ConnectionInput>): string => {
  try {
    read(connection, rest);
    return "read";
  } catch (error) {
    if (error instanceof RedshiftError && error.kind === "config") return error.message;
    throw error;
  }
};

describe("the endpoint", () => {
  test("is the fields, and the port 5439 where none is set", () => {
    const connection = { host: "127.0.0.1", user: "IAM:alice", password: PASSWORD, database: "dev" };
    expect(readConnectionOptions({ connection })).toEqual({ ...connection, port: 5_439, tls: null });
    expect(read({ host: "[::1]" }).host).toBe("::1");
    expect(read({ host: "::1" }).host).toBe("::1");
    expect([displayed("::1", 1), displayed("db", 2)]).toEqual(["[::1]:1", "db:2"]);
  });

  test("takes no address that holds more than a name, as AWS's console shows one", () => {
    const name = "my-cluster.abc123.eu-west-1.redshift.amazonaws.com";
    for (const host of [`${name}:5439/dev`, `${name}:5439`, `${name}/dev`, `jdbc:redshift://${name}`, "[::1]:5439"]) {
      expect(refusal({ host })).toStartWith("Host takes the endpoint's name alone");
    }
    expect(refusal({ host: name }, { tls: { mode: "verify-full" } })).toBe("read");
  });

  test("checks a certificate in every mode but require, against Host or the far end of the tunnel", () => {
    const mode = (name: string) => read({ host: "db.example" }, { tls: { mode: name as "require" } }).tls;
    expect(read({}, { tls: { mode: "disable" } }).tls).toBeNull();
    expect(mode("require")).toMatchObject({ rejectUnauthorized: false, identity: "db.example" });
    for (const name of ["verify-system", "verify-ca", "verify-full"]) {
      expect([name, mode(name)?.rejectUnauthorized]).toEqual([name, true]);
    }
    const through = { tls: { mode: "verify-full" }, tunnelFarEnd: { host: "far.example.", port: 1 } } as const;
    expect(read({}, through)).toMatchObject({ tls: { identity: "far.example" } });
    const material = { mode: "verify-ca", caCert: "CA", clientCert: "C", clientKey: "K" } as const;
    expect(read({}, { tls: material }).tls).toMatchObject({
      ca: Buffer.from("CA"),
      cert: Buffer.from("C"),
      key: Buffer.from("K"),
    });
  });
});

test("a field that is missing, of another type, too long or with a NUL is refused, and no value is repeated", () => {
  const cases: readonly (readonly [string, ConnectionInput["connection"], Partial<ConnectionInput>?])[] = [
    ["Host is required: the endpoint of the cluster or workgroup.", { host: "" }],
    ["User is required.", { user: "" }],
    ["Password is required.", { password: "" }],
    ["Database is required.", { database: "" }],
    ["User must be text.", { user: 5 }],
    ["User is longer than 512 bytes.", { user: "x".repeat(513) }],
    ["Database holds a character that cannot be sent.", { database: "a\0secret" }],
    ["Password is longer than 4096 bytes.", { password: "\u00e9".repeat(2_049) }],
    ["Password holds a character that cannot be sent.", { password: "se\0cret" }],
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
  expect(refusal({ host: "db.example", allowInsecureAuth: true })).toBe("read");
  expect(refusal({ host: "db.example" }, { tls: { mode: "require" } })).toBe("read");
  expect(refusal({}, { tunnelFarEnd: { host: "db.example", port: 5_439 } })).toBe("read");
});
