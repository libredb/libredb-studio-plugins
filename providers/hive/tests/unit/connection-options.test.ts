/** The endpoint of a connection, and every refusal of the connection's rules before any socket. */
import { describe, expect, test } from "bun:test";
import type { ConnectionInput } from "../../src/connection-options";
import { readConnectionOptions } from "../../src/connection-options";
import { HiveError } from "../../src/errors";

type Fields = ConnectionInput["connection"];

function read(connection: Fields, rest: Partial<ConnectionInput> = {}) {
  return readConnectionOptions({ engine: "hive", connection: { host: "db.example.com", ...connection }, ...rest });
}

function refusal(work: () => unknown): string {
  try {
    work();
  } catch (error) {
    if (error instanceof HiveError && error.kind === "config") return error.message;
    throw error;
  }
  throw new Error("expected a refusal");
}

describe("the endpoint", () => {
  test("an empty connection reads the engine's own port and login, and anonymous for both words", () => {
    expect(read({})).toEqual({
      engine: "hive",
      host: "db.example.com",
      port: 10_000,
      transport: "binary",
      path: "cliservice",
      auth: "password",
      user: "anonymous",
      password: "anonymous",
      secrets: [],
      database: "default",
      tls: null,
      display: "db.example.com:10000",
    });
    const impala = read({}, { engine: "impala" });
    expect([impala.port, impala.auth]).toEqual([21_050, "none"]);
  });

  test("every field is read, and an IPv6 host loses its brackets and keeps them in the display", () => {
    const endpoint = read(
      {
        host: "[2001:db8::1]",
        port: 28_000,
        thriftTransport: "http",
        apiPath: "a/b",
        thriftAuth: "password",
        user: "alice",
        password: "secret",
        database: "shop",
      },
      { engine: "impala", tls: { mode: "verify-full" } },
    );
    expect(endpoint).toMatchObject({
      host: "2001:db8::1",
      transport: "http",
      path: "a/b",
      auth: "password",
      user: "alice",
      password: "secret",
      secrets: ["secret"],
      database: "shop",
      display: "[2001:db8::1]:28000",
    });
  });

  test.each([
    ["disable", undefined],
    ["require", false],
    ["verify-system", true],
    ["verify-ca", true],
    ["verify-full", true],
  ] as const)("SSL mode %s verifies: %p", (mode, verifies) => {
    expect(read({}, { tls: { mode } }).tls?.rejectUnauthorized).toBe(verifies as boolean);
  });

  test("a certificate is checked against the host without its last dot, or against the tunnel's far end", () => {
    const tls = { mode: "verify-full", caCert: "ca", clientCert: "cert", clientKey: "key" } as const;
    expect(read({ host: "db.example.com." }, { tls }).tls).toEqual({
      rejectUnauthorized: true,
      ca: Buffer.from("ca"),
      cert: Buffer.from("cert"),
      key: Buffer.from("key"),
      identity: "db.example.com",
    });
    const tunnelled = read({ host: "127.0.0.1" }, { tls, tunnelFarEnd: { host: "far.example.com", port: 1 } });
    expect(tunnelled.tls?.identity).toBe("far.example.com");
  });
});

const LONG = "x".repeat(4_097);

describe("the refusals", () => {
  test.each([
    [{ host: "" }, "Host is required."],
    [{ thriftTransport: "udp" }, "Transport is one of binary and http."],
    [{ thriftAuth: "kerberos" }, "Authentication is one of password and none."],
    [{ apiPath: "cliservice" }, "HTTP Path is set but Transport is Binary: nothing would use it."],
    [{ thriftTransport: "http", apiPath: "/cliservice" }, "HTTP Path takes a plain path"],
    [{ thriftTransport: "http", apiPath: "a/../b" }, "HTTP Path takes a plain path"],
    [{ thriftTransport: "http", apiPath: "a?b=c" }, "HTTP Path takes a plain path"],
    [{ thriftAuth: "none", password: "secret" }, "A password is set but Authentication is None"],
    [{ user: "a\0b" }, "User may not contain a control character."],
    [{ password: "a\0b" }, "Password may not contain a control character."],
    [{ thriftTransport: "http", user: "a:b" }, "User may not contain : over HTTP"],
    [{ user: LONG }, "User is longer than 1024 characters."],
    [{ password: LONG }, "Password is longer than 4096 characters."],
    [{ database: LONG }, "Database is longer than 128 characters."],
    [{ user: 7 }, "User must be text."],
    [{ allowInsecureAuth: "yes" }, '"Send the password without TLS" must be true or false.'],
  ] as const)("%j is refused by name", (connection, words) => {
    const message = refusal(() => read(connection as unknown as Fields));
    expect(message).toContain(words);
    expect(message).toEndWith("Nothing was sent.");
    expect(message).not.toContain("secret");
  });

  test("Impala's binary port is refused with HTTP, whether it is written or left empty", () => {
    for (const port of [undefined, 21_050]) {
      const connection = { thriftTransport: "http", ...(port === undefined ? {} : { port }) };
      expect(refusal(() => read(connection, { engine: "impala" }))).toStartWith(
        "Port 21050 is Impala's binary port: its HTTP port is usually 28000.",
      );
    }
    expect(read({ thriftTransport: "http", port: 28_000 }, { engine: "impala" }).port).toBe(28_000);
  });

  test("an unknown SSL mode, half a client pair and another engine are refused", () => {
    expect(refusal(() => read({}, { tls: { mode: "prefer" as "require" } }))).toStartWith("SSL mode is one of");
    expect(refusal(() => read({}, { tls: { mode: "require", clientCert: "cert" } }))).toContain("both or neither");
    expect(refusal(() => read({}, { engine: "other" }))).toContain("serves no such engine");
  });

  test("a password without TLS is refused unless the host is this machine, a tunnel carries it or the user agreed", () => {
    const connection = { password: "secret" };
    expect(refusal(() => read(connection))).toContain("would send its password without TLS");
    expect(refusal(() => read({ ...connection, thriftTransport: "http" }))).toContain("without TLS");
    expect(read({ ...connection, allowInsecureAuth: true }).password).toBe("secret");
    expect(read({ ...connection, host: "127.0.0.1" }).password).toBe("secret");
    expect(read(connection, { tls: { mode: "require" } }).password).toBe("secret");
    expect(read(connection, { tunnelFarEnd: { host: "far", port: 1 } }).password).toBe("secret");
    // The word anonymous is no secret, so a login without a password crosses the network as it is.
    expect(read({ user: "alice" }).password).toBe("anonymous");
  });
});
