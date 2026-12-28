/**
 * The `hive` engine end to end through the record Studio's host serves, against a product in the test process that
 * answers as Apache Hive and as Spark SQL behind Apache Kyuubi do.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { type FakeHive, type FakeOptions, failed, startFakeHive } from "../helpers/fake-hive";
import { READS, REFUSED } from "../helpers/read-only-forms";
import { selfSignedPair } from "../helpers/self-signed";
import { open, opened, type Opening, PASSWORD, refusalOf } from "../helpers/served";
import { wireMessage } from "../helpers/wire";

const servers: FakeHive[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.stop()));
});

async function started(options: FakeOptions = {}): Promise<FakeHive> {
  const server = await startFakeHive(options);
  servers.push(server);
  return server;
}

const ONE = { columns: [{ name: "a", type: 3 }], rows: [[1]] };

describe("open", () => {
  test.each([
    ["Apache Hive", "4.2.1", "4.2.1", "Apache Hive 4.2.1"],
    ["Spark SQL", "3.5.9", "Spark 3.5.9", "Spark 3.5.9"],
  ] as const)(
    "%s is opened over TCP and HTTP and closes its session by name",
    async (product, version, says, about) => {
      for (const mode of ["sasl", "nosasl", "http"] as const) {
        const server = await started({ product, version, mode });
        const connection = {
          ...(mode === "http" ? { thriftTransport: "http" } : {}),
          ...(mode === "nosasl" ? { thriftAuth: "none", password: "" } : {}),
          database: "Shop",
        };
        const hive = await opened(server.port, { connection });
        expect(hive.answer).toEqual({ serverVersion: says, engineUser: "alice" });
        expect(await hive.health()).toMatchObject({ description: about, databaseSize: "N/A", slowQueries: [] });
        await hive.close();
        expect(server.names().at(-1)).toBe("CloseSession");
        const open = server.calls.find(({ name }) => name === "OpenSession")?.request;
        expect(open).toMatchObject({ "2": "alice", "4": { "use:database": "Shop" } });
        expect(Bun.inspect(server.calls, { depth: 10 })).not.toContain(PASSWORD);
      }
    },
  );

  test("a certificate that is not verified and an older release are cautions", async () => {
    const server = await started({ version: "3.1.3", tls: selfSignedPair() });
    const hive = await opened(server.port, { tls: { mode: "require" } });
    expect(hive.answer.cautions).toEqual([{ id: "unverified-tls" }, { id: "older-release", values: { major: 3 } }]);
    await hive.close();
  });

  test("a wrong password, a missing database and Impala are refused, and no session is left", async () => {
    const other = await started({ product: "Impala", version: "4.5.3" });
    expect(await refusalOf(open(other.port))).toMatchObject({
      kind: "config",
      message: "This server is Apache Impala: choose Apache Impala as the connection's type.",
    });
    const server = await started();
    // `sh_p` is a pattern that matches `shop`, and no database.
    expect(await refusalOf(open(server.port, { connection: { database: "sh_p" } }))).toMatchObject({
      kind: "config",
      message: 'Database "sh_p" does not exist on this server, or this user may not see it.',
    });
    for (const each of [other, server]) {
      expect(each.names().filter((name) => name === "CloseSession")).toHaveLength(1);
      while (each.connections.open > 0) await Bun.sleep(1);
    }
    const refusing = await started({
      instead: (call) =>
        call.name === "OpenSession" ? failed("Failed to open new session: Database nope does not exist") : undefined,
    });
    expect(await refusalOf(open(refusing.port, { connection: { database: "nope" } }))).toMatchObject({
      kind: "config",
      message: 'Database "nope" does not exist on this server, or this user may not see it.',
    });
  });

  test("a missing database behind Kyuubi, which its engine says at the first call, is one of the settings", async () => {
    const server = await started({
      product: "Spark SQL",
      instead: ({ name }) =>
        name === "GetInfo"
          ? failed("org.apache.kyuubi.KyuubiSQLException: [SCHEMA_NOT_FOUND] The schema `nope` cannot be found.")
          : undefined,
    });
    expect(await refusalOf(open(server.port, { connection: { database: "nope" } }))).toMatchObject({
      kind: "config",
      message: 'Database "nope" does not exist on this server, or this user may not see it.',
    });
  });

  test("a version that holds the password, or is too long, is shown neither by the open nor by the health", async () => {
    const withheld = "(the server's text was withheld because it contained the configured credential)";
    const leftOut = "(the server's text was left out because it is longer than 1 MiB)";
    const encoded = Buffer.from(PASSWORD).toString("base64");
    for (const [version, says] of [
      [`4.2.1 ${PASSWORD}`, withheld],
      [`4.2.1 ${encoded}`, withheld],
      [`4.2.1 ${"x".repeat(1_048_576)}${PASSWORD}`, leftOut],
    ] as const) {
      const server = await started({ version });
      const hive = await opened(server.port);
      expect(hive.answer).toEqual({ serverVersion: says, engineUser: "alice" });
      expect(await hive.health()).toMatchObject({ description: `Apache Hive ${says}` });
      await hive.close();
    }
  });

  test("a product name that holds the password is not shown, and one that is the password is still known", async () => {
    const odd = await started({
      instead: ({ name, request }) =>
        name === "GetInfo" && request["2"] === 17
          ? [
              [1, { struct: [[1, { i32: 0 }]] }],
              [2, { struct: [[1, { string: `Hive ${PASSWORD}` }]] }],
            ]
          : undefined,
    });
    const hive = await opened(odd.port);
    expect(JSON.stringify([hive.answer, await hive.health()])).not.toContain(PASSWORD);
    expect(await hive.health()).toMatchObject({ description: "Apache Hive 4.2.1" });
    await hive.close();
    for (const [engine, product, description] of [
      ["impala", "Impala", "Apache Impala 4.2.1"],
      ["hive", "Spark SQL", "Spark 4.2.1"],
    ] as const) {
      const server = await started({ product });
      const known = await opened(server.port, { engine, connection: { password: product } });
      expect(await known.health()).toMatchObject({ description });
      await known.close();
    }
  });

  test("an exception of the protocol is told in the server's words, and withheld where they hold the password", async () => {
    for (const [words, says] of [
      ["no such method", "no such method"],
      [`denied alice:${PASSWORD}`, "withheld"],
    ] as const) {
      // oxlint-disable-next-line no-await-in-loop -- one server after another.
      const server = await started({
        instead: ({ name }) => (name === "OpenSession" ? wireMessage(name, 1, [[1, { string: words }]], 3) : undefined),
      });
      // oxlint-disable-next-line no-await-in-loop -- one server after another.
      const refusal = await refusalOf(open(server.port));
      expect(refusal.message).toStartWith("The server did not carry out OpenSession: ");
      expect(refusal.message).toContain(says);
      expect(Bun.inspect(refusal, { depth: 10 })).not.toContain(PASSWORD);
    }
  });

  test("a server of an older version of the protocol is refused", async () => {
    const server = await started({
      instead: ({ name }) =>
        name === "OpenSession"
          ? [
              [1, { struct: [[1, { i32: 0 }]] }],
              [2, { i32: 4 }],
              [
                3,
                {
                  struct: [
                    [
                      1,
                      {
                        struct: [
                          [1, { string: "s".repeat(16) }],
                          [2, { string: "s".repeat(16) }],
                        ],
                      },
                    ],
                  ],
                },
              ],
            ]
          : undefined,
    });
    expect((await refusalOf(open(server.port))).message).toBe(
      "This server speaks version 5 of HiveServer2's protocol, and this provider needs version 6 or later.",
    );
  });

  test("a server that lets no user change a setting is opened without it", async () => {
    const fixed = "hive.server2.async.exec.async.compile";
    const server = await started({
      instead: ({ name, request }) =>
        name === "OpenSession" && `set:hiveconf:${fixed}` in (request["4"] as object)
          ? failed(
              `Failed to open new session: java.lang.IllegalArgumentException: Cannot modify ${fixed} at runtime. It is not in list of params that are allowed to be modified at runtime`,
            )
          : undefined,
    });
    const hive = await opened(server.port);
    const sent = server.calls.filter(({ name }) => name === "OpenSession").map(({ request }) => request["4"]);
    expect(sent.map((each) => Object.keys(each as object))).toEqual([
      [`set:hiveconf:${fixed}`, "set:hiveconf:hive.resultset.use.unique.column.names", "use:database"],
      ["set:hiveconf:hive.resultset.use.unique.column.names", "use:database"],
    ]);
    await hive.close();
    // A setting the package did not ask for is a refusal like any other.
    const refusing = await started({
      instead: ({ name }) => (name === "OpenSession" ? failed("Cannot modify other.setting at runtime.") : undefined),
    });
    expect(await refusalOf(open(refusing.port))).toMatchObject({ kind: "connection" });
    expect(refusing.names()).toEqual(["OpenSession"]);
  });

  test("a call without an egress service opens no socket", async () => {
    const server = await started();
    expect(await refusalOf(open(server.port, { egress: null }))).toMatchObject({ kind: "config" });
    expect(server.connections.made).toBe(0);
  });

  test("a server that expects a login is told apart when none is sent", async () => {
    const server = await started({ mode: "nosasl", instead: () => "close" });
    const refusal = await refusalOf(open(server.port, { connection: { thriftAuth: "none", password: "" } }));
    expect(refusal).toMatchObject({
      kind: "config",
      message:
        "The server did not answer. It probably expects a login: choose User and password. If this is the server's HTTP port, choose HTTP as Transport.",
    });
  });
});

describe("a statement", () => {
  test("goes out as written without its last semicolon, and answers its rows and types", async () => {
    const server = await started({ statement: () => ONE });
    const hive = await opened(server.port);
    const answer = await hive.execute("-- first\nSELECT 1; -- done");
    expect(server.statements).toEqual(["-- first\nSELECT 1"]);
    expect(answer).toMatchObject({ pageApplied: false, warnings: [] });
    expect(answer.results[0]?.columns).toEqual([{ name: "a", type: "int" }]);
    await answer.results[0]?.close();
    expect(await hive.rows("SELECT 1")).toEqual([[1]]);
    await hive.close();
  });

  test("a write answers the rows it wrote, and none where the server says none", async () => {
    const server = await started({
      product: "Spark SQL",
      statement: (text) => (text.startsWith("INSERT") ? { written: 3 } : {}),
    });
    const hive = await opened(server.port);
    expect((await hive.execute("INSERT INTO t VALUES (1)")).results[0]).toMatchObject({ columns: [], rowCount: 3 });
    expect((await hive.execute("CREATE TABLE t (a INT)")).results[0]?.rowCount).toBeUndefined();
    await hive.close();
  });

  test("a failure carries the server's reason, its code, its state and its place in the text", async () => {
    const server = await started({
      statement: () => ({
        state: 5,
        sqlState: "42000",
        failure:
          "Error while compiling statement: FAILED: SemanticException [Error 10001]: Line 2:5 Table not found 'nope'; Query ID: hive_20261228151750_d7beb981",
      }),
    });
    const hive = await opened(server.port);
    expect(await refusalOf(hive.execute("SELECT *\nFROM nope"))).toEqual({
      kind: "query",
      message: "SemanticException [Error 10001]: Line 2:5 Table not found 'nope'",
      engineCode: "10001",
      sqlState: "42000",
      position: 15,
    });
    // The failed operation is closed and the session is still there.
    expect(server.names().at(-1)).not.toBe("ExecuteStatement");
    await hive.close();
  });

  test("a text without a statement, a long one and an administration command are not sent", async () => {
    const server = await started();
    const hive = await opened(server.port);
    for (const [text, words] of [
      ["-- nothing", "There is no statement in this text."],
      [`SELECT '${"x".repeat(1_048_576)}'`, "The statement is longer than 1 MiB."],
      ["/* now */ :shutdown()", "Studio does not send Impala's administration commands."],
    ] as const) {
      expect(await refusalOf(hive.execute(text))).toEqual({
        kind: "refused-before-send",
        outcome: "not-sent",
        message: `${words} Nothing was sent.`,
      });
    }
    expect(server.statements).toEqual([]);
    await hive.close();
  });
});

describe("read-only mode", () => {
  const modes: readonly (readonly [string, Opening, string])[] = [
    [
      "the connection's",
      { policy: { refuseWrites: true } },
      "This connection is read-only: turn off Read-only in its settings to write.",
    ],
    [
      "the operator's",
      { policy: { refuseWrites: true }, seedId: "seed" },
      "This connection is read-only (set in the operator's seed file).",
    ],
    [
      "the profile's",
      { policy: { readOnly: true, sendsStatements: false } },
      "This run opens the connection read-only (agent execution profile).",
    ],
  ];

  test.each(modes)("%s sends no call for any refused form, and says why", async (_label, opening, sentence) => {
    const server = await started({ statement: () => ONE });
    const hive = await opened(server.port, opening);
    const before = server.calls.length;
    for (const [, statement] of REFUSED) {
      const refusal = await refusalOf(hive.execute(statement));
      expect({ statement, kind: refusal.kind, outcome: refusal.outcome }).toEqual({
        statement,
        kind: "refused-before-send",
        outcome: "not-sent",
      });
    }
    expect(server.calls.length).toBe(before);
    expect(await refusalOf(hive.execute("DROP TABLE t"))).toMatchObject({
      message: `This statement is not one Studio can tell is a read. ${sentence} Nothing was sent.`,
    });
    await hive.close();
  });

  test("every read is sent", async () => {
    const server = await started({ statement: () => ONE });
    const hive = await opened(server.port, { policy: { refuseWrites: true } });
    for (const statement of READS) expect(await hive.rows(statement)).toEqual([[1]]);
    expect(server.statements).toHaveLength(READS.length);
    await hive.close();
  });

  test("a connection that is not read-only sends a write", async () => {
    const server = await started();
    const hive = await opened(server.port);
    await hive.execute("DROP TABLE t");
    expect(server.statements).toEqual(["DROP TABLE t"]);
    await hive.close();
  });
});
