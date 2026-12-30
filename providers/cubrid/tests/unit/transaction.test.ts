/** The transaction of a connection: what is committed and when, and what is refused once it is gone. */
import { expect, test } from "bun:test";
import type { Broker, BrokerOptions, Script } from "../helpers/broker";
import { connected, sentTo, until } from "../helpers/connected";
import { type Opened, type Opening, refusalOf } from "../helpers/served";
import { errorOf } from "../helpers/wire";

const UNSENT =
  "The time of the call ended while it waited for a connection or for the statement before it. Nothing was sent.";
const ENDED = "This transaction has ended. Begin again.";
const inside = { transaction: true } as const;

const script = (statement: string): Script => {
  if (statement === "SLOW") return { type: 20, runsFor: 5_000 };
  const type = { COMMIT: 2, ROLLBACK: 16, INSERT: 20, SAVEPOINT: 32 }[statement.split(" ").at(-1) as string] ?? 21;
  if (statement === "DEADLOCK") return { type: 20, error: { code: -72, message: "aborted by the system" } };
  if (statement === "BAD") return { type: 20, error: { code: -670, message: "unique constraint" } };
  if (statement === "ROLLBACK TO s" || statement === "ROLLBACK WORK TO SAVEPOINT s") return { type: 16 };
  return { type, runsFor: statement.startsWith("PAUSE") ? 60 : 0 };
};

async function begun(options: BrokerOptions = {}, opening: Opening = {}) {
  const { broker, on } = await connected(script, options, opening);
  expect(await begin(on)).toEqual({ sessionState: "in-transaction", stateReported: true });
  return { broker, on };
}
const begin = (on: Opened) => on.transaction({ action: "begin" });
const state = async (on: Opened) => (await on.transaction({ action: "state" })).sessionState;
/** Waits until the transaction's first statement runs: between its two requests an end could still come first. */
const runs = (broker: Broker) => until(() => sentTo(broker).includes("execute"));

test("begin, statements and commit run on one connection of their own, where nothing commits by itself", async () => {
  const { broker, on } = await begun();
  expect((await on.execute("INSERT", inside)).sessionState).toBe("in-transaction");
  expect(await on.rows("SELECT", inside)).toEqual([[1]]);
  await on.rows("OUTSIDE");
  expect(await on.transaction({ action: "commit" })).toEqual({ sessionState: "not-in-transaction" });
  const own = broker.requests.filter(({ session }) => session === 2);
  // What PREPARE and EXECUTE are told of a commit, and what the end of the transaction says.
  const told = own.flatMap(({ fn, args }): (number | string | undefined)[] => {
    if (fn === 2) return [args[2]?.[0]];
    if (fn === 3) return [args[6]?.[0]];
    return fn === 1 ? [`end ${args[0]?.[0]}`] : [];
  });
  expect(told).toEqual([0, 0, 0, 0, "end 1"]);
  expect(broker.requests.find(({ text }) => text === "OUTSIDE")?.session).toBe(3);
});

test("of two begins at once one is refused, and one transaction is open", async () => {
  const { broker, on } = await connected(script);
  const both = await Promise.allSettled([begin(on), begin(on)]);
  expect(both.map(({ status }) => status)).toEqual(["fulfilled", "rejected"]);
  expect(broker.signIns).toHaveLength(2);
});

test("a second begin is refused, and so is a commit without a transaction, but a rollback is not", async () => {
  const { broker, on } = await begun();
  expect((await refusalOf(begin(on))).message).toBe("A transaction is open on this connection already.");
  await on.transaction({ action: "rollback" });
  expect(sentTo(broker)).toEqual(["rollback"]);
  expect(await refusalOf(on.transaction({ action: "commit" }))).toMatchObject({ kind: "transaction-lost" });
  expect(await on.transaction({ action: "rollback" })).toEqual({ sessionState: "not-in-transaction" });
  expect(await refusalOf(on.execute("INSERT", inside))).toMatchObject({
    message: "No transaction is open on this connection. Begin one first.",
  });
});

test("a statement that fails keeps the transaction, and a deadlock ends it", async () => {
  const { broker, on } = await begun();
  await refusalOf(on.execute("BAD", inside));
  expect(await state(on)).toBe("in-transaction");
  await refusalOf(on.execute("DEADLOCK", inside));
  expect(await state(on)).toBe("not-in-transaction");
  expect(await refusalOf(on.execute("INSERT", inside))).toMatchObject({
    kind: "transaction-lost",
    message: "CUBRID rolled this transaction back to end a deadlock. Begin again.",
  });
  expect(broker.statements()).not.toContain("INSERT");
  await begin(on);
  expect((await on.execute("INSERT", inside)).sessionState).toBe("in-transaction");
});

test("a COMMIT or a ROLLBACK among the statements ends it, and the next one is not sent", async () => {
  for (const end of ["COMMIT", "ROLLBACK", "EXECUTE COMMIT"]) {
    // oxlint-disable-next-line no-await-in-loop -- each broker is its own.
    const { broker, on } = await begun();
    // oxlint-disable-next-line no-await-in-loop -- each broker is its own.
    expect((await on.execute(end, inside)).sessionState).toBe("not-in-transaction");
    // oxlint-disable-next-line no-await-in-loop -- each broker is its own.
    expect((await refusalOf(on.execute("INSERT", inside))).message).toBe(ENDED);
    expect(broker.statements()).not.toContain("INSERT");
  }
});

test("a savepoint and the way back to it leave it open", async () => {
  const { on } = await begun();
  for (const statement of ["SAVEPOINT", "ROLLBACK TO s", "ROLLBACK WORK TO SAVEPOINT s"]) {
    // oxlint-disable-next-line no-await-in-loop -- one statement follows another.
    expect([statement, (await on.execute(statement, inside)).sessionState]).toEqual([statement, "in-transaction"]);
  }
});

test("a commit whose answer is lost, or that runs out of time, is told as one that may have taken effect", async () => {
  const lost = await begun({ intercept: ({ fn }) => (fn === 1 ? "close" : undefined) });
  expect(await refusalOf(lost.on.transaction({ action: "commit" }))).toMatchObject({
    kind: "connection",
    message: "The server closed the connection before it answered. The commit may or may not have taken effect.",
  });
  expect(await state(lost.on)).toBe("not-in-transaction");
});

test("a statement lost with its connection before it ran is told with what became of the transaction", async () => {
  const { broker, on } = await begun({ intercept: ({ text }) => (text === "SELECT LOST" ? "close" : undefined) });
  await on.execute("INSERT", inside);
  expect(await refusalOf(on.execute("SELECT LOST", inside))).toMatchObject({
    kind: "transaction-lost",
    outcome: "not-sent",
    message:
      "The connection of this transaction was closed, and CUBRID rolls it back. Begin again. This statement did not run.",
  });
  expect(await state(on)).toBe("not-in-transaction");
  expect(broker.statements()).toEqual(["INSERT", "SELECT LOST"]);
  expect(broker.connections.made).toBe(2);
});

test("a statement whose turn comes behind the end of the transaction is not sent", async () => {
  for (const first of ["PAUSE", "PAUSE COMMIT"]) {
    // oxlint-disable-next-line no-await-in-loop -- each broker is its own.
    const { broker, on } = await begun();
    const running = on.execute(first, inside);
    // oxlint-disable-next-line no-await-in-loop -- each broker is its own.
    await runs(broker);
    const ending = first === "PAUSE" ? on.transaction({ action: "commit" }) : undefined;
    // oxlint-disable-next-line no-await-in-loop -- the end is asked for first, and waits behind what runs.
    await Bun.sleep(5);
    const late = refusalOf(on.execute("INSERT", inside));
    const last = refusalOf(first === "PAUSE" ? on.execute("LAST", inside) : on.transaction({ action: "commit" }));
    // oxlint-disable-next-line no-await-in-loop -- each broker is its own.
    await Promise.all([running, ending]);
    // oxlint-disable-next-line no-await-in-loop -- each broker is its own.
    for (const refused of await Promise.all([late, last])) {
      expect(refused).toMatchObject({ kind: "transaction-lost", message: ENDED });
    }
    expect(broker.statements()).toEqual([first]);
    expect(sentTo(broker).filter((each) => each === "commit")).toHaveLength(first === "PAUSE" ? 1 : 0);
  }
});

test("a cancel of what only waits in a transaction, a commit too, leaves the transaction as it is", async () => {
  const { broker, on } = await begun();
  const running = on.execute("PAUSE", inside);
  await runs(broker);
  const waiting = refusalOf(on.execute("INSERT", { ...inside, runId: "w" }));
  const commit = refusalOf(on.transaction({ action: "commit" }, { signal: AbortSignal.timeout(10) }));
  await on.cancel("w");
  expect([(await waiting).kind, await commit]).toMatchObject(["cancelled", { kind: "timeout", message: UNSENT }]);
  expect((await running).sessionState).toBe("in-transaction");
  expect(broker.statements()).toEqual(["PAUSE"]);
  expect(await on.transaction({ action: "commit" })).toEqual({ sessionState: "not-in-transaction" });
});

test("a cancel in a transaction ends its statement alone", async () => {
  const { broker, on } = await begun();
  const running = refusalOf(on.execute("SLOW", { ...inside, runId: "r" }));
  await until(() => broker.requests.some(({ fn }) => fn === 3));
  await on.cancel("r");
  expect((await running).kind).toBe("cancelled");
  expect(await state(on)).toBe("in-transaction");
  expect((await on.execute("INSERT", inside)).sessionState).toBe("in-transaction");
  expect(await on.transaction({ action: "commit" })).toEqual({ sessionState: "not-in-transaction" });
  expect(broker.signals).toHaveLength(1);
});

test("a rollback that is stopped while it waits ends the transaction all the same, and says so", async () => {
  const { broker, on } = await begun();
  const running = refusalOf(on.execute("PAUSE", inside));
  running.catch(() => {});
  await runs(broker);
  const refused = await refusalOf(on.transaction({ action: "rollback" }, { signal: AbortSignal.timeout(10) }));
  expect(refused).toMatchObject({
    kind: "timeout",
    message: `${UNSENT} The connection of this transaction was closed instead, and CUBRID rolls it back.`,
  });
  expect(await state(on)).toBe("not-in-transaction");
  expect(sentTo(broker)).not.toContain("rollback");
  await until(() => broker.connections.open === 1);
});

test("a rollback behind a statement that ended the transaction is no failure", async () => {
  const { broker, on } = await begun();
  const running = on.execute("PAUSE COMMIT", inside);
  await runs(broker);
  const rollback = on.transaction({ action: "rollback" });
  await running;
  expect(await rollback).toEqual({ sessionState: "not-in-transaction" });
});

test("an end the server refuses is told in its words, and the statement behind it is not sent", async () => {
  for (const action of ["commit", "rollback"] as const) {
    // oxlint-disable-next-line no-await-in-loop -- each broker is its own.
    const { broker, on } = await begun({
      intercept: ({ fn }) => (fn === 1 ? errorOf({ code: -1_146, message: "resource busy" }) : undefined),
    });
    const running = on.execute("PAUSE", inside);
    // oxlint-disable-next-line no-await-in-loop -- each broker is its own.
    await runs(broker);
    const ending = refusalOf(on.transaction({ action }));
    // oxlint-disable-next-line no-await-in-loop -- the end is asked for first.
    await Bun.sleep(5);
    const behind = refusalOf(on.execute("INSERT", inside));
    // oxlint-disable-next-line no-await-in-loop -- each broker is its own.
    await running;
    // oxlint-disable-next-line no-await-in-loop -- each broker is its own.
    const refused = await ending;
    expect(refused.kind).toBe("query");
    expect(refused.message).toBe(
      action === "commit"
        ? "resource busy"
        : "resource busy. The connection of this transaction was closed instead, and CUBRID rolls it back.",
    );
    // oxlint-disable-next-line no-await-in-loop -- each broker is its own.
    expect((await behind).message).toBe(ENDED);
    expect(broker.statements()).toEqual(["PAUSE"]);
    // oxlint-disable-next-line no-await-in-loop -- each broker is its own.
    expect(await state(on)).toBe("not-in-transaction");
  }
});

test("a begin that fails leaves no connection and no transaction", async () => {
  const { broker, on } = await connected(script, { slowBy: 20 });
  const refused = await refusalOf(on.transaction({ action: "begin" }, { signal: AbortSignal.timeout(10) }));
  expect(refused.kind).toBe("timeout");
  await until(() => broker.connections.open === 1);
  expect(await state(on)).toBe("not-in-transaction");
});

test("a read-only connection has a transaction to read in, whose commit keeps nothing", async () => {
  const { broker, on } = await begun({}, { policy: { refuseWrites: true } });
  await on.rows("SELECT 1 FROM t", inside);
  expect((await refusalOf(on.execute("DELETE FROM t", inside))).kind).toBe("refused-before-send");
  expect(await on.transaction({ action: "commit" })).toEqual({ sessionState: "not-in-transaction" });
  expect(sentTo(broker)).toEqual(["prepare", "execute", "close", "rollback"]);
});
