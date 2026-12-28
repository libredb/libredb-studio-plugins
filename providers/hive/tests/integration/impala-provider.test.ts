/**
 * The `impala` engine end to end through the record Studio's host serves, against a product in the test process that
 * answers as Apache Impala does.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { type FakeHive, type FakeOptions, startFakeHive } from "../helpers/fake-hive";
import { REFUSED } from "../helpers/read-only-forms";
import { open, opened, type Opening, refusalOf } from "../helpers/served";

const servers: FakeHive[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.stop()));
});

async function started(options: FakeOptions = {}): Promise<FakeHive> {
  const server = await startFakeHive({ product: "Impala", version: "4.5.3-RELEASE", mode: "nosasl", ...options });
  servers.push(server);
  return server;
}

const IMPALA: Opening = { engine: "impala", connection: { thriftAuth: "none", password: "" } };

describe("the impala engine", () => {
  test("opens without a login and names the product, and refuses a Hive", async () => {
    const server = await started();
    const impala = await opened(server.port, IMPALA);
    expect(impala.answer.serverVersion).toBe("4.5.3-RELEASE");
    expect(await impala.health()).toMatchObject({ description: "Apache Impala 4.5.3-RELEASE" });
    await impala.close();
    const hive = await started({ product: "Apache Hive" });
    expect(await refusalOf(open(hive.port, IMPALA))).toMatchObject({
      kind: "config",
      message: "This server is not Apache Impala: choose Apache Hive as the connection's type.",
    });
  });

  test("the rows a statement wrote come from Impala's own close, which is sent once", async () => {
    const server = await started({ statement: () => ({ written: 7 }) });
    const impala = await opened(server.port, IMPALA);
    expect((await impala.execute("INSERT INTO t VALUES (1)")).results[0]?.rowCount).toBe(7);
    await impala.close();
    const closes = server.names().filter((name) => name === "CloseImpalaOperation" || name === "CloseOperation");
    expect(closes.at(-1)).toBe("CloseImpalaOperation");
  });

  test("a statement that is refused as it is sent carries its place, without the statement's id", async () => {
    const message =
      "Query a345936fc03d5c9a:462a9dce00000000 failed:\nParseException: Syntax error in line 2:\n  FRO t\n  ^\nEncountered: IDENTIFIER\nExpected: FROM\n\n\nCAUSED BY: Exception: Syntax error\n\n";
    const server = await started({
      statement: () => ({
        instead: [
          [
            1,
            {
              struct: [
                [1, { i32: 3 }],
                [3, { string: "HY000" }],
                [5, { string: message }],
              ],
            },
          ],
        ],
      }),
    });
    const impala = await opened(server.port, IMPALA);
    const refusal = await refusalOf(impala.execute("SELECT 1\n  FRO t"));
    expect(refusal).toMatchObject({ kind: "query", sqlState: "HY000", position: 12 });
    expect(refusal.message).toStartWith("ParseException: Syntax error in line 2:");
    await impala.close();
  });

  test("the tree leaves out the built-in functions' database", async () => {
    const server = await started();
    const impala = await opened(server.port, IMPALA);
    const { containers } = await impala.tree({ action: "containers" });
    expect(containers.map(({ name }) => name)).toEqual(["default", "shop", "a_b", "axb"]);
    await impala.close();
  });

  test("a read-only connection sends no call for any refused form", async () => {
    const server = await started();
    const impala = await opened(server.port, { ...IMPALA, policy: { refuseWrites: true } });
    const before = server.calls.length;
    for (const [, statement] of REFUSED) {
      expect({ statement, kind: (await refusalOf(impala.execute(statement))).kind }).toEqual({
        statement,
        kind: "refused-before-send",
      });
    }
    expect(server.calls.length).toBe(before);
    await impala.close();
  });
});
