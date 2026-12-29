/** The record of the engine `saphana` from its open to its close, as Studio's host calls it. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { type HanaServer, startHanaServer } from "../helpers/hana-server";
import { open, type Opened, type Opening, opened, refusalOf } from "../helpers/served";
import { resultSet, table, TYPE } from "../helpers/wire";

let server: HanaServer;
const handles: Opened[] = [];

beforeEach(async () => {
  server = await startHanaServer({
    schema: "SALES",
    answer: ({ text }) => {
      if (text.includes("SYS.SCHEMAS")) return table([["SALES"]]);
      if (text === "SELECT NOPE") {
        const message = "invalid column name: NOPE: line 1 col 8 (at pos 7)";
        return { error: { code: 260, message, position: 7 } };
      }
      return resultSet([{ name: "N", type: TYPE.int }], [[1]]);
    },
  });
});
afterEach(async () => {
  await Promise.all(handles.splice(0).map((each) => each.close()));
  await server.idle();
  await server.stop();
});

async function connect(opening: Opening = {}): Promise<Opened> {
  const on = await opened(server.port, opening);
  handles.push(on);
  return on;
}

test("a connection opens, runs a statement, lists its schemas and closes without anything left", async () => {
  const on = await connect();
  expect(on.answer).toEqual({ serverVersion: "2.00.089.06.1", engineUser: "ALICE" });
  expect(await on.rows("SELECT N FROM T")).toEqual([[1]]);
  expect((await on.tree({ action: "containers" })).containers).toMatchObject([
    { name: "SALES", isSessionDefault: true },
  ]);
});

test("a failure carries the server's code and its place, and no password", async () => {
  const on = await connect();
  expect(await refusalOf(on.execute("SELECT NOPE"))).toMatchObject({ kind: "query", engineCode: "260", position: 8 });
  const refused = await refusalOf(open(server.port, { connection: { password: "another-secret" } }));
  expect(refused.kind).toBe("authentication");
  expect(JSON.stringify(refused)).not.toContain("another-secret");
});

test("a server of another release is told apart", async () => {
  await server.stop();
  server = await startHanaServer({ connectOptions: { 44: "4.00.000.00.1" }, answer: () => table([[1]]) });
  expect((await connect()).answer.cautions).toEqual([{ id: "unmeasured-release", values: { major: 4 } }]);
});

describe("a read-only connection", () => {
  const reasons: readonly (readonly [string, Opening])[] = [
    ["turn off Read-only in its settings", { policy: { refuseWrites: true } }],
    ["set in the operator's seed file", { policy: { refuseWrites: true }, seedId: "seed" }],
  ];

  test.each(reasons)("sends no write and says why: %s", async (words, opening) => {
    const on = await connect(opening);
    server.requests.length = 0;
    const writes = ["DELETE FROM T", "SELECT S.NEXTVAL FROM DUMMY", "CALL P()", "SELECT 1 FROM DUMMY; DROP TABLE T"];
    for (const statement of writes) {
      // oxlint-disable-next-line no-await-in-loop -- one statement follows another.
      const { kind, message } = await refusalOf(on.execute(statement));
      expect([statement, kind, message.includes(words)]).toEqual([statement, "refused-before-send", true]);
    }
    // However a statement can come.
    const inside = { transaction: true } as const;
    await on.transaction({ action: "begin" });
    server.requests.length = 0;
    for (const request of [{ params: [1] }, inside, { ...inside, params: [1] }]) {
      // oxlint-disable-next-line no-await-in-loop -- one statement follows another.
      const { kind } = await refusalOf(on.execute("DELETE FROM T WHERE N = ?", request));
      expect([request, kind]).toEqual([request, "refused-before-send"]);
    }
    expect(server.requests).toEqual([]);
    await on.transaction({ action: "rollback" });
    expect(await on.rows("SELECT N FROM T")).toEqual([[1]]);
    expect(server.requests.some(({ text }) => text === "SET TRANSACTION READ ONLY")).toBe(true);
  });

  test("is what a run of the agent profile opens too", async () => {
    expect((await connect({ policy: { readOnly: true } })).answer.refine).toMatchObject({ explain: null });
    expect((await connect()).answer.refine).toBeUndefined();
  });
});
