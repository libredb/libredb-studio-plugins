/** The transaction of a connection: what the server commits by itself, and what is refused once it is gone. */
import { afterEach, expect, test } from "bun:test";
import { type HanaServer, type HanaServerOptions, startHanaServer } from "../helpers/hana-server";
import { type Opened, type Opening, opened, refusalOf } from "../helpers/served";
import { affected, errorPart, flags, table } from "../helpers/wire";

const COMMIT = 67;
const ROLLBACK = 68;
let server: HanaServer;
let on: Opened;
afterEach(async () => {
  await on.close();
  await server.stop();
});

async function connect(opening: Opening = {}, options: HanaServerOptions = {}): Promise<void> {
  server = await startHanaServer({
    ...options,
    answer: ({ text }) => {
      if (text === "SLOW") return "hold";
      if (text === "COMMITS") return [affected(0), flags({ 1: true })];
      if (text === "DEADLOCK") {
        return { failed: true, parts: [errorPart({ code: 133, message: "deadlock" }), flags({ 0: true })] };
      }
      if (text === "BAD") return { error: { code: 301, message: "unique constraint violated" } };
      return text.startsWith("SET TRANSACTION") ? [flags({ 1: true })] : table([[1]]);
    },
  });
  on = await opened(server.port, opening);
}

const inside = { transaction: true } as const;
const begin = () => on.transaction({ action: "begin" });
const state = async () => (await on.transaction({ action: "state" })).sessionState;

test("begin, statements and commit run on one connection of their own, where nothing commits by itself", async () => {
  await connect();
  expect(await begin()).toEqual({ sessionState: "in-transaction", stateReported: true });
  expect((await on.execute("INSERT", inside)).sessionState).toBe("in-transaction");
  await on.rows("OUTSIDE");
  expect(await on.transaction({ action: "commit" })).toEqual({ sessionState: "not-in-transaction" });
  const own = server.requests.filter(({ connection, type }) => connection === 2 && type < 65);
  expect(own.map(({ text, commits }) => [text, commits])).toEqual([
    ["SET TRANSACTION AUTOCOMMIT DDL OFF", false],
    ["INSERT", false],
  ]);
  const last = server.requests.filter(({ type }) => type === COMMIT);
  expect(last.map(({ connection, commits }) => [connection, commits])).toEqual([[2, false]]);
  expect(server.requests.find(({ text }) => text === "OUTSIDE")).toMatchObject({ connection: 3, commits: true });
});

test("a second begin is refused, and so is a commit without a transaction, but a rollback is not", async () => {
  await connect();
  await begin();
  expect((await refusalOf(begin())).message).toBe("A transaction is open on this connection already.");
  await on.transaction({ action: "rollback" });
  expect(server.requests.filter(({ type }) => type === ROLLBACK)).toHaveLength(1);
  expect(await refusalOf(on.transaction({ action: "commit" }))).toMatchObject({ kind: "transaction-lost" });
  expect(await on.transaction({ action: "rollback" })).toEqual({ sessionState: "not-in-transaction" });
  expect(await refusalOf(on.execute("INSERT", inside))).toMatchObject({
    message: "No transaction is open on this connection. Begin one first.",
  });
});

test("a statement that fails keeps the transaction, and one the server rolls back with it does not", async () => {
  await connect();
  await begin();
  await refusalOf(on.execute("BAD", inside));
  expect(await state()).toBe("in-transaction");
  await refusalOf(on.execute("DEADLOCK", inside));
  expect(await state()).toBe("not-in-transaction");
  expect(await refusalOf(on.execute("INSERT", inside))).toMatchObject({
    kind: "transaction-lost",
    message: "SAP HANA rolled this transaction back: 133. Begin again.",
  });
  expect(server.statements()).not.toContain("INSERT");
  await begin();
  expect((await on.execute("INSERT", inside)).sessionState).toBe("in-transaction");
});

test("a statement that commits ends the transaction, and the next one is not sent", async () => {
  await connect();
  await begin();
  expect((await on.execute("COMMITS", inside)).sessionState).toBe("not-in-transaction");
  expect((await refusalOf(on.execute("INSERT", inside))).message).toBe(
    "This transaction ended with a statement in it. Begin again.",
  );
  expect(server.statements()).not.toContain("INSERT");
});

test("a commit whose answer is lost is told as one that may have taken effect", async () => {
  await connect({}, { intercept: ({ type }) => (type === COMMIT ? "close" : undefined) });
  await begin();
  expect(await refusalOf(on.transaction({ action: "commit" }))).toMatchObject({
    kind: "connection",
    message: "The connection to the server was lost during the commit. It may or may not have taken effect.",
  });
  expect(await state()).toBe("not-in-transaction");
});

test("a cancel in a transaction closes its connection, which rolls it back", async () => {
  await connect();
  await begin();
  const running = refusalOf(on.execute("SLOW", { ...inside, runId: "r" }));
  // oxlint-disable-next-line no-await-in-loop -- each turn looks again.
  while (!server.statements().includes("SLOW")) await Bun.sleep(1);
  await on.cancel("r");
  expect((await running).kind).toBe("cancelled");
  expect(await state()).toBe("not-in-transaction");
  expect((await refusalOf(on.execute("INSERT", inside))).message).toBe(
    "The connection of this transaction was closed, and SAP HANA rolled it back. Begin again.",
  );
});

test("a read-only connection has a transaction to read in, without a setting that counts as a write", async () => {
  await connect({ policy: { refuseWrites: true } });
  await begin();
  await on.execute("SELECT 1 FROM DUMMY", inside);
  expect((await refusalOf(on.execute("DELETE FROM T", inside))).kind).toBe("refused-before-send");
  expect(server.statements()).toEqual(["SELECT 1 FROM DUMMY"]);
});
