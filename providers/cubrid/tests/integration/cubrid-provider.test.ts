/** The record of the engine `cubrid` from its open to its close, as Studio's host calls it. */
import { describe, expect, test } from "bun:test";
import type { ExecuteRequest } from "@libredb/provider-sdk/calls";
import { connected, until } from "../helpers/connected";
import { open, type Opening, refusalOf } from "../helpers/served";
import { errorOf, TYPE } from "../helpers/wire";

test("a connection opens, runs a statement, lists its owners and closes without anything left", async () => {
  const { broker, on } = await connected((statement) =>
    statement.includes("db_user") ? { columns: [{ name: "name", type: TYPE.varchar }], rows: [["ALICE"]] } : {},
  );
  expect(on.answer).toEqual({ serverVersion: "11.4.7.1995.1a2b3c4", engineUser: "ALICE" });
  expect(await on.rows("SELECT 1")).toEqual([[1]]);
  expect((await on.tree({ action: "containers" })).containers).toMatchObject([
    { name: "ALICE", isSessionDefault: true },
  ]);
  await on.close();
  await broker.idle();
});

test("a failure carries the server's code and its place, and no password", async () => {
  const { broker, on } = await connected(undefined, {
    intercept: ({ text }) =>
      text === "SELECT 1 +"
        ? errorOf({ code: -493, message: "Syntax: In line 1, column 10 before END OF STATEMENT\nunexpected '+'" })
        : undefined,
  });
  expect(await refusalOf(on.execute("SELECT 1 +"))).toMatchObject({ kind: "query", engineCode: "-493", position: 10 });
  const refused = await refusalOf(open(broker.port, { connection: { password: "another-secret" } }));
  expect(refused.kind).toBe("authentication");
  expect(JSON.stringify(refused)).not.toContain("another-secret");
});

test("another release and another encoding of the database are told apart", async () => {
  const cautionsOf = async (facts: object, opening: Opening = {}) =>
    (await connected(undefined, { facts }, opening)).on.answer.cautions;
  expect(await cautionsOf({ version: "11.3.1.1000" })).toEqual([
    { id: "unmeasured-release", values: { major: 11, minor: 3 } },
  ]);
  expect(await cautionsOf({ version: "11.2.9.0866" })).toBeUndefined();
  expect(await cautionsOf({ charset: "iso88591" })).toEqual([{ id: "text-iso88591" }]);
  expect(await cautionsOf({ charset: "euckr" })).toEqual([{ id: "text-euckr" }]);
  expect(await cautionsOf({ charset: "iso88591" }, { connection: { textEncoding: "iso-8859-1" } })).toBeUndefined();
});

describe("a read-only connection", () => {
  const reasons: readonly (readonly [string, Opening])[] = [
    ["turn off Read-only in its settings", { policy: { refuseWrites: true } }],
    ["set in the operator's seed file", { policy: { refuseWrites: true }, seedId: "seed" }],
  ];

  test.each(reasons)("sends no write, however it comes, and says why: %s", async (words, opening) => {
    const { broker, on } = await connected(undefined, {}, opening);
    await on.transaction({ action: "begin" });
    const ways: readonly Partial<ExecuteRequest>[] = [{}, { scope: "a" }, { plan: true }, { transaction: true }];
    const writes = ["DELETE FROM t", "CALL p()", "CREATE TABLE t (a INT)"];
    for (const statement of writes) {
      for (const request of ways) {
        // oxlint-disable-next-line no-await-in-loop -- one statement follows another.
        const { kind, message } = await refusalOf(on.execute(statement, request));
        expect([statement, request, kind, message.includes(words)]).toEqual([
          statement,
          request,
          "refused-before-send",
          true,
        ]);
      }
    }
    expect(broker.statements()).toEqual([]);
    expect(await on.rows("SELECT 1")).toEqual([[1]]);
    await until(() => broker.connections.open === 2);
  });
});
