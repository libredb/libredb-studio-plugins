/** A change of the schema: started once whatever is lost, asked after until it is over, and told by its operation. */
import { afterEach, describe, expect, test } from "bun:test";
import { DDL_SENTENCES as S } from "../../src/ddl";
import type { RpcName } from "../../src/rpc";
import { type Fate, type Script, stopServers } from "../helpers/fake-spanner";
import { DATABASE, only, opened, refusalOf } from "../helpers/served";

afterEach(stopServers);

const CREATE = "CREATE TABLE t (id INT64) PRIMARY KEY (id)";
const at = (name: RpcName, fate: Fate, ...calls: number[]): Script => ({
  looks: 0,
  fate: (each, nth) => (each === name && calls.includes(nth) ? fate : undefined),
});

test("is started under an id of the package's own and asked after until it is over", async () => {
  const { fake, execute, session } = await opened({ looks: 2 });
  const answer = await execute(`${CREATE};\n`);
  expect(only(answer).columns).toEqual([]);
  expect(answer.pageApplied).toBe(false);
  const [start, ...looks] = fake.received;
  expect(start?.request).toMatchObject({ database: DATABASE, statements: [CREATE] });
  expect(start?.request.operation_id).toMatch(/^libredb_[0-9a-f]{32}$/);
  expect(looks.map(({ name }) => name)).toEqual(["GetOperation", "GetOperation", "GetOperation"]);
  expect(looks[0]?.request.name).toBe(`${DATABASE}/operations/${start?.request.operation_id}`);
  expect(session.runs.size).toBe(0);
});

test("a fault of the text is told, and nothing is asked after", async () => {
  const details =
    "Error parsing Spanner DDL statement: CREATE TABLE t : Syntax error on line 1, column 15: Expecting '(' but found end";
  const { fake, execute } = await opened(at("UpdateDatabaseDdl", { status: 3, details }, 1));
  const told = await refusalOf(execute("CREATE TABLE t "));
  expect(told.kind).toBe("query");
  expect(told.message).not.toContain("CREATE TABLE");
  expect(fake.received).toHaveLength(1);
});

describe("a lost answer", () => {
  test("of a start that was made is found by its id, and the start goes out once", async () => {
    const { fake, execute } = await opened(at("UpdateDatabaseDdl", { lose: "after" }, 1));
    await execute(CREATE);
    expect(fake.count("UpdateDatabaseDdl")).toBe(1);
    expect(fake.changes.size).toBe(1);
  });

  test("of a start that never arrived is told, and the start goes out once", async () => {
    const { fake, execute, session } = await opened(at("UpdateDatabaseDdl", { lose: "before" }, 1));
    expect(await refusalOf(execute(CREATE))).toEqual({ kind: "connection", message: S.notTaken });
    expect(fake.count("UpdateDatabaseDdl")).toBe(1);
    expect(fake.changes.size).toBe(0);
    expect(session.runs.size).toBe(0);
  });

  test("of a start, with no answer to any question behind it, is told as not known", async () => {
    const { fake, execute } = await opened({
      fate: (name) => (name === "UpdateDatabaseDdl" ? { lose: "after" } : { lose: "before" }),
    });
    const [operation] = [...fake.changes.keys()];
    expect(operation).toBeUndefined();
    const { kind, message } = await refusalOf(execute(CREATE));
    expect(kind).toBe("connection");
    expect(message).toMatch(/may go on in Spanner as operation libredb_[0-9a-f]{32}/);
  });

  test("of a look is asked for again", async () => {
    const { execute, fake } = await opened(at("GetOperation", { lose: "before" }, 1, 2, 3));
    await execute(CREATE);
    expect(fake.count("GetOperation")).toBe(4);
  });

  test("of five looks in a row is told as not known", async () => {
    const { execute, session } = await opened(at("GetOperation", { lose: "before" }, 1, 2, 3, 4, 5));
    expect((await refusalOf(execute(CREATE))).message).toMatch(/^The connection was lost while the schema/);
    expect(session.runs.size).toBe(0);
  });
});

test("an operation that ends with an error is told as it", async () => {
  const { execute, fake } = await opened({
    looks: 0,
    fate: (name) => {
      const [change] = fake.changes.values();
      if (name === "GetOperation" && change !== undefined) change.error = { code: 9, message: "Table t has data" };
      return undefined;
    },
  });
  expect(await refusalOf(execute(CREATE))).toEqual({ kind: "query", message: "Table t has data." });
});

test("the time limit leaves the change to go on and names it", async () => {
  const { execute, fake, session } = await opened({});
  const { kind, message } = await refusalOf(execute(CREATE, {}, { deadlineMs: 300 }));
  expect(kind).toBe("timeout");
  expect(message).toMatch(/goes on in Spanner as operation libredb_[0-9a-f]{32}\. It is not cancelled/);
  expect(fake.count("CancelOperation")).toBe(0);
  expect(session.runs.size).toBe(0);
});

test("a stop asks the server to cancel once, however long the change goes on", async () => {
  const { fake, execute, cancel } = await opened({ looks: 6, heedsCancel: false });
  const answer = execute(CREATE, { runId: "run" });
  while (fake.count("GetOperation") === 0) {
    // oxlint-disable-next-line no-await-in-loop -- looks again after a moment.
    await Bun.sleep(1);
  }
  expect(await cancel("run")).toBe(false);
  expect((await answer).warnings).toEqual([{ message: S.made, severity: "info" }]);
  expect(fake.count("GetOperation")).toBeGreaterThan(4);
  expect(fake.count("CancelOperation")).toBe(1);
});

test("a start whose answer is lost is asked after three times", async () => {
  const { fake, execute } = await opened({
    looks: 0,
    fate: (name, nth) =>
      name === "UpdateDatabaseDdl"
        ? { lose: "after" }
        : name === "GetOperation" && nth < 3
          ? { lose: "before" }
          : undefined,
  });
  await execute(CREATE);
  expect(fake.count("GetOperation")).toBe(3);
});

test("a start is told as unknown to the server only where every answer said so", async () => {
  const { execute } = await opened({
    fate: (name, nth) =>
      name === "UpdateDatabaseDdl" || (name === "GetOperation" && nth === 1) ? { lose: "before" } : undefined,
  });
  expect((await refusalOf(execute(CREATE))).message).toMatch(/^The connection was lost while the schema/);
});

test("lost looks count only where they come one behind the other", async () => {
  const { fake, execute } = await opened({
    looks: 2,
    fate: (name, nth) => (name === "GetOperation" && nth % 4 !== 0 ? { lose: "before" } : undefined),
  });
  await execute(CREATE);
  expect(fake.count("GetOperation")).toBe(12);
});

test.each([
  [7, "permission", /^Denied\. /],
  [16, "authentication", /^Google refused the token\. .*revoked\. /],
] as const)("a refused question after the change (%i) is told in the server's words", async (status, kind, begins) => {
  const { execute, session } = await opened(at("GetOperation", { status, details: "Denied" }, 1));
  const told = await refusalOf(execute(CREATE));
  expect(told.kind).toBe(kind);
  expect(told.message).toMatch(begins);
  expect(told.message).toMatch(/The schema change may go on in Spanner as operation libredb_[0-9a-f]{32}\. Look at/);
  expect(told.message).not.toContain("lost");
  expect(session.runs.size).toBe(0);
});

test("a close names the operation that goes on, and says once that the connection was closed", async () => {
  const { execute, fake, close } = await opened({});
  const told = refusalOf(execute(CREATE));
  while (fake.count("GetOperation") === 0) {
    // oxlint-disable-next-line no-await-in-loop -- looks again after a moment.
    await Bun.sleep(1);
  }
  await close();
  expect((await told).message).toMatch(
    /^The connection was closed\. The schema change goes on in Spanner as operation libredb_[0-9a-f]{32}\.$/,
  );
});
