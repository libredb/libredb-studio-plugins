/** The transaction of a connection: what the server commits by itself, and what is refused once it is gone. */
import { afterEach, expect, test } from "bun:test";
import { type HanaServer, type HanaServerOptions, startHanaServer } from "../helpers/hana-server";
import { type Opened, type Opening, opened, refusalOf } from "../helpers/served";
import { affected, errorPart, flags, table } from "../helpers/wire";

const UNSENT =
  "The time of the call ended while it waited for a connection or for the statement before it. Nothing was sent.";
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
    answer: async ({ text }) => {
      if (text === "SLOW") return "hold";
      if (text.startsWith("PAUSE")) await Bun.sleep(60);
      if (text === "PAUSE AND COMMIT") return [affected(0), flags({ 1: true })];
      if (text === "COMMITS") return [affected(0), flags({ 1: true })];
      if (text === "ROLLS BACK") return [affected(0), flags({ 0: true })];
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

test.each(["COMMITS", "ROLLS BACK"])(
  "a statement ends the transaction, and the next one is not sent: %s",
  async (end) => {
    await connect();
    await begin();
    expect((await on.execute(end, inside)).sessionState).toBe("not-in-transaction");
    expect((await refusalOf(on.execute("INSERT", inside))).message).toBe("This transaction has ended. Begin again.");
    expect(server.statements()).not.toContain("INSERT");
  },
);

test("a commit whose answer is lost is told as one that may have taken effect", async () => {
  await connect({}, { intercept: ({ type }) => (type === COMMIT ? "close" : undefined) });
  await begin();
  expect(await refusalOf(on.transaction({ action: "commit" }))).toMatchObject({
    kind: "connection",
    message: "The connection to the server was lost during the commit. It may or may not have taken effect.",
  });
  expect(await state()).toBe("not-in-transaction");
});

const sent = async (statement: string): Promise<void> => {
  // oxlint-disable-next-line no-await-in-loop -- each turn looks again.
  while (!server.statements().includes(statement)) await Bun.sleep(1);
};

test("a commit the server answers with a rollback is told as one", async () => {
  await connect({}, { intercept: ({ type }) => (type === COMMIT ? [flags({ 0: true })] : undefined) });
  await begin();
  expect(await refusalOf(on.transaction({ action: "commit" }))).toMatchObject({
    kind: "transaction-lost",
    message: "SAP HANA rolled this transaction back instead of committing it. Begin again.",
  });
  expect(await state()).toBe("not-in-transaction");
});

test("a commit that runs out of time is told as one that may have taken effect, and a rollback is not", async () => {
  await connect({}, { intercept: ({ type }) => (type === COMMIT || type === ROLLBACK ? "hold" : undefined) });
  const ending = (action: "commit" | "rollback") =>
    refusalOf(on.transaction({ action }, { signal: AbortSignal.timeout(30) }));
  await begin();
  expect(await ending("commit")).toMatchObject({
    kind: "timeout",
    message: "The server did not answer within the time of the call. The commit may or may not have taken effect.",
  });
  await begin();
  expect((await ending("rollback")).message).toBe("The server did not answer within the time of the call.");
  expect(await state()).toBe("not-in-transaction");
});

test.each(["PAUSE", "PAUSE AND COMMIT"])(
  "a statement whose turn comes behind the end of the transaction is not sent: %s",
  async (first) => {
    await connect();
    await begin();
    const running = on.execute(first, inside);
    await sent(first);
    const ending = first === "PAUSE" ? on.transaction({ action: "commit" }) : undefined;
    // The end is asked for first, and waits behind the statement that runs.
    await Bun.sleep(5);
    const late = refusalOf(on.execute("INSERT", inside));
    const prepared = refusalOf(on.execute("INSERT ?", { ...inside, params: [1] }));
    const commit = refusalOf(first === "PAUSE" ? on.execute("LAST", inside) : on.transaction({ action: "commit" }));
    await Promise.all([running, ending]);
    for (const refused of [late, prepared, commit]) {
      // oxlint-disable-next-line no-await-in-loop -- all of them are under way.
      expect(await refused).toMatchObject({
        kind: "transaction-lost",
        message: "This transaction has ended. Begin again.",
      });
    }
    expect(server.statements().filter((text) => text !== first && !text.startsWith("SET "))).toEqual([]);
    expect(server.requests.filter(({ type }) => type === COMMIT)).toHaveLength(first === "PAUSE" ? 1 : 0);
  },
);

test("a cancel of what only waits in a transaction, a commit too, leaves the transaction as it is", async () => {
  await connect();
  await begin();
  const running = on.execute("PAUSE", inside);
  await sent("PAUSE");
  const waiting = refusalOf(on.execute("INSERT", { ...inside, runId: "w" }));
  const commit = refusalOf(on.transaction({ action: "commit" }, { signal: AbortSignal.timeout(10) }));
  await on.cancel("w");
  expect([(await waiting).kind, await commit]).toMatchObject(["cancelled", { kind: "timeout", message: UNSENT }]);
  expect((await running).sessionState).toBe("in-transaction");
  expect((await on.execute("UPDATE", inside)).sessionState).toBe("in-transaction");
  expect(server.statements()).toEqual(["SET TRANSACTION AUTOCOMMIT DDL OFF", "PAUSE", "UPDATE"]);
  expect(await on.transaction({ action: "commit" })).toEqual({ sessionState: "not-in-transaction" });
});

test("a rollback that is stopped while it waits ends the transaction all the same, and says so", async () => {
  await connect();
  await begin();
  const running = refusalOf(on.execute("SLOW", inside));
  await sent("SLOW");
  const refused = await refusalOf(on.transaction({ action: "rollback" }, { signal: AbortSignal.timeout(10) }));
  expect(refused).toMatchObject({
    kind: "timeout",
    message: `${UNSENT} The connection of this transaction was closed instead, and SAP HANA rolls it back.`,
  });
  expect((await running).kind).toBe("connection");
  expect(await state()).toBe("not-in-transaction");
  expect(server.requests.filter(({ type }) => type === ROLLBACK)).toEqual([]);
});

test("a rollback that waits behind a statement that is cancelled says that the transaction is rolled back", async () => {
  await connect();
  await begin();
  const running = refusalOf(on.execute("SLOW", { ...inside, runId: "r" }));
  await sent("SLOW");
  const rollback = refusalOf(on.transaction({ action: "rollback" }));
  await Bun.sleep(5);
  await on.cancel("r");
  expect((await running).kind).toBe("cancelled");
  expect(await rollback).toMatchObject({
    kind: "transaction-lost",
    message:
      "The connection of this transaction was closed before the rollback was sent, and SAP HANA rolled it back. Begin again.",
  });
});

test("a rollback behind a statement that ended the transaction is no failure", async () => {
  await connect();
  await begin();
  const running = on.execute("PAUSE AND COMMIT", inside);
  await sent("PAUSE AND COMMIT");
  const rollback = on.transaction({ action: "rollback" });
  await running;
  expect(await rollback).toEqual({ sessionState: "not-in-transaction" });
});

test.each([
  ["commit", COMMIT],
  ["rollback", ROLLBACK],
] as const)(
  "a %s the server refuses is told in its words, and the statement behind it is not sent",
  async (action, asked) => {
    await connect(
      {},
      {
        intercept: ({ type }) => (type === asked ? { error: { code: 146, message: "resource busy" } } : undefined),
      },
    );
    await begin();
    const running = on.execute("PAUSE", inside);
    await sent("PAUSE");
    const ending = refusalOf(on.transaction({ action }));
    await Bun.sleep(5);
    const behind = refusalOf(on.execute("INSERT", inside));
    await running;
    const refused = await ending;
    expect(refused).toMatchObject({ kind: "query", engineCode: "146" });
    expect(refused.message).toContain("resource busy");
    expect(refused.message).not.toContain("may or may not");
    expect((await behind).message).toBe("This transaction has ended. Begin again.");
    expect(server.statements()).not.toContain("INSERT");
    expect(await state()).toBe("not-in-transaction");
  },
);

test("a begin that fails leaves no connection", async () => {
  await connect(
    {},
    { intercept: ({ text }) => (text.includes("AUTOCOMMIT") ? { error: { code: 7, message: "no" } } : undefined) },
  );
  expect((await refusalOf(begin())).kind).toBe("query");
  // oxlint-disable-next-line no-await-in-loop -- each turn looks again.
  while (server.connections.open > 1) await Bun.sleep(1);
  expect(await state()).toBe("not-in-transaction");
});

test("a cancel in a transaction closes its connection, which rolls it back", async () => {
  await connect();
  await begin();
  const running = refusalOf(on.execute("SLOW", { ...inside, runId: "r" }));
  await sent("SLOW");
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
