/**
 * The served record against a scripted server: an open and what it is refused for, a run and the ways it is stopped,
 * and what may never happen: a write on a read-only connection, a write sent twice, a secret in an answer, a rejection
 * nobody waits for.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { loopbackEgress, throwingEgress } from "../helpers/egress";
import { scripted, until } from "../helpers/line";
import { type Entry, Nodes } from "../helpers/nodes";
import { callContext, type Opening, openContext, refusalOf, served, SIGN_IN } from "../helpers/served";
import { session, type TestSession } from "../helpers/session";
import { type Scripted, type Sent, STATE } from "../helpers/zookeeper-server";

const READS = new Set(["exists", "getData", "getAcl", "getChildren", "count", "whoami"]);
const MAYBE = "The write may have been carried out: read the node before you send it again.";
const WRITES = [
  "create /new x",
  "create -s /new x",
  "create -c /new",
  "create -t 1000 /new",
  "set /a x",
  "set -v 0 /a x",
  "delete /a",
  "setAcl /a world:anyone:r",
];

const unhandled: unknown[] = [];
const seen = (error: unknown) => unhandled.push(error);
beforeEach(() => {
  unhandled.length = 0;
  process.on("unhandledRejection", seen);
});
afterEach(async () => {
  await Bun.sleep(5);
  process.off("unhandledRejection", seen);
  expect(unhandled).toEqual([]);
});

const planted = () => new Nodes().plant("/a", { data: "1" }).plant("/a/b", { data: "2" }).plant("/c");
const opening = async (port: number, more?: Opening) => served().open(openContext(port, more));

/** Every call of the record that is no command of the editor. */
async function everyRead({ provider, handle, run, scan }: TestSession): Promise<void> {
  const context = callContext();
  await provider.health?.(handle, context);
  await provider.testConnection?.check?.(handle, context);
  await provider.monitoring?.panel?.(handle, { panel: "overview" }, context);
  await provider.objects?.source?.(handle, { path: ["/a"], kind: "node" }, context);
  await scan({ pattern: "/" });
  for (const command of ["ls /", "ls --data /", "get /a", "stat /a", "getAcl /a", "getAllChildrenNumber /", "whoami"]) {
    // oxlint-disable-next-line no-await-in-loop -- one run after another.
    await run(command);
  }
}

describe("an open", () => {
  test("holds one connection, and asks for the version on one of its own once the session is there", async () => {
    const { server } = await session();
    expect([server.connections, server.dialled]).toEqual([1, 2]);
    await until(() => server.open === 1);
  });

  test("that is refused leaves no connection behind", async () => {
    const server = await scripted({ sasl: {} });
    const refused = opening(server.port, { connection: { ...SIGN_IN, signIn: "sasl" } });
    expect(await refusalOf(refused)).toMatchObject({ kind: "authentication" });
    await until(() => server.open === 0);
    expect(server.dialled).toBe(1);
  });

  test("that is stopped, or whose time is over, ends at once", async () => {
    const server = await scripted({ greeting: null });
    const stop = new AbortController();
    setTimeout(() => stop.abort(), 20);
    expect((await refusalOf(opening(server.port, { signal: stop.signal }))).kind).toBe("cancelled");
    const started = performance.now();
    expect((await refusalOf(opening(server.port, { deadlineMs: 60 }))).kind).toBe("timeout");
    expect(performance.now() - started).toBeLessThan(1_000);
    await until(() => server.open === 0);
  });

  test("dials the one address, the word included, through the egress service", async () => {
    const egress = loopbackEgress();
    const server = await scripted();
    const provider = served();
    const { handle } = await provider.open(
      openContext(server.port, { egress, connection: { host: "zookeeper.example" } }),
    );
    expect(egress.asked).toEqual(["zookeeper.example", "zookeeper.example"]);
    await provider.close(handle, callContext());
    const refusal = new Error("This address is blocked.");
    const thrown = await opening(server.port, { egress: throwingEgress(refusal) }).catch((error: unknown) => error);
    expect(thrown).toBe(refusal);
    expect((await refusalOf(opening(server.port, { egress: null }))).kind).toBe("config");
    expect(server.dialled).toBe(2);
  });
});

describe("a read-only connection", () => {
  // Studio's host refuses a statement of a session that is read-only and sends statements, so that policy is stated
  // without the second member here: what is asked is the package's own gate.
  const POLICIES = {
    "by readOnly alone": { readOnly: true, refuseWrites: false, sendsStatements: false },
    "by refuseWrites alone": { readOnly: false, refuseWrites: true },
    "by both": { readOnly: true, refuseWrites: true, sendsStatements: false },
  };

  test.each(Object.entries(POLICIES))("%s refuses each write before anything is sent", async (_, policy) => {
    const nodes = planted();
    const open = await session({ nodes }, { policy });
    const before = Bun.inspect(nodes.nodes, { depth: 5 });
    for (const statement of WRITES) {
      // oxlint-disable-next-line no-await-in-loop -- one run after another.
      expect(await refusalOf(open.run(statement))).toEqual({
        kind: "refused-before-send",
        outcome: "not-sent",
        message: `This connection is read-only, and ${statement.split(" ")[0]} writes. Nothing was sent.`,
      });
    }
    expect(open.asked()).toEqual([]);
    await everyRead(open);
    expect(open.asked().filter((name) => !READS.has(name))).toEqual([]);
    expect(Bun.inspect(nodes.nodes, { depth: 5 })).toBe(before);
    expect(before).toContain("mzxid");
  });

  test("is no read-only one where neither is set, and each write is sent once", async () => {
    for (const statement of WRITES) {
      // oxlint-disable-next-line no-await-in-loop -- each has a server of its own.
      const open = await session({ nodes: planted().plant("/a", { data: "1" }) });
      if (statement === "delete /a") open.server.nodes.nodes.delete("/a/b");
      // oxlint-disable-next-line no-await-in-loop -- as above.
      await open.run(statement);
      expect(open.asked()).toHaveLength(1);
    }
  });
});

const ORDERS = {
  "a cancel alone": ["cancel"],
  "an abort alone": ["abort"],
  "an abort, then a cancel": ["abort", "cancel"],
  "a cancel, then an abort": ["cancel", "abort"],
} as const;

describe.each(Object.entries(ORDERS))("a stop by %s", (_name, order) => {
  async function stopped(open: TestSession, statement: string, afterMs: number) {
    const stop = new AbortController();
    // One name for all of them, which a run that was stopped must have given back.
    const runId = "one";
    const run = refusalOf(open.run(statement, { unlimited: true }, runId, stop.signal));
    await Bun.sleep(afterMs);
    for (const step of order) {
      if (step === "abort") stop.abort();
      // oxlint-disable-next-line no-await-in-loop -- the order is what is tested.
      else await open.provider.console?.cancel?.(open.handle, { runId }, callContext());
    }
    return run;
  }
  const slowly = async (): Promise<Scripted> => {
    await Bun.sleep(4);
    return "usual";
  };

  test("ends a read at each of its steps, and the session goes on over its connection", async () => {
    const nodes = planted();
    for (let at = 0; at < 60; at += 1) nodes.plant(`/a/${at}`, { data: String(at) });
    const open = await session({ nodes, answers: slowly });
    for (let at = 0; at < 6; at += 1) {
      // oxlint-disable-next-line no-await-in-loop -- one run after another.
      expect(await stopped(open, "ls --data /a", at * 9)).toEqual({
        kind: "cancelled",
        message: "The run was stopped.",
      });
      // oxlint-disable-next-line no-await-in-loop -- the next request gets its own answer.
      expect((await open.run("get /a/b")).rows[0]?.value).toBe("2");
    }
    expect(open.server.connections).toBe(1);
  });

  test("tells what became of a write, which is sent once", async () => {
    const open = await session({ nodes: planted(), answers: slowly });
    for (let at = 0; at < 6; at += 1) {
      const path = `/new-${at}`;
      // oxlint-disable-next-line no-await-in-loop -- one run after another.
      const { message } = await stopped(open, `create ${path} x`, at === 0 ? 0 : 2);
      const made = open.server.nodes.nodes.has(path);
      expect(message).toBe(
        made ? "The run was stopped, and the write was carried out." : "The run was stopped. Nothing was sent.",
      );
      // oxlint-disable-next-line no-await-in-loop -- as above.
      expect((await open.run("get /a")).rows[0]?.value).toBe("1");
    }
    const created = open.server.requests.filter(({ name }) => name === "create").map(({ path }) => path);
    expect(new Set(created).size).toBe(created.length);
    expect(created.length).toBeGreaterThanOrEqual(5);
    expect(open.server.connections).toBe(1);
  });
});

describe("a run", () => {
  test("that is not there, or is over, is not cancelled", async () => {
    const open = await session();
    const cancel = () => open.provider.console?.cancel?.(open.handle, { runId: "one" }, callContext());
    expect(await cancel()).toEqual({ cancelled: false });
    await open.run("ls /", undefined, "one");
    expect(await cancel()).toEqual({ cancelled: false });
  });

  test("ends with the close, as every call that waits", async () => {
    const open = await session({ answers: ({ path }) => (path === "/a" ? "silent" : "usual"), nodes: planted() });
    const run = refusalOf(open.run("get /a"));
    await until(() => open.asked().includes("getData"));
    await open.close();
    expect((await run).message).toBe("The connection was closed.");
    await until(() => open.server.open === 0);
  });

  test("ends with the statement timeout as a failure of the time, and no stop", async () => {
    const open = await session(
      { answers: ({ path }) => (path === "/a" ? "silent" : "usual"), nodes: planted() },
      { statementTimeoutMs: 30 },
    );
    expect(await refusalOf(open.run("get /a"))).toEqual({
      kind: "timeout",
      message: "The server did not answer in 1 second.",
    });
  });

  test("keeps its own failure where a stop follows it", async () => {
    const open = await session({ nodes: planted() });
    const stop = new AbortController();
    const refused = refusalOf(open.run("get /none", undefined, undefined, stop.signal));
    void refused.then(() => stop.abort());
    expect((await refused).message).toBe("The node /none does not exist.");
  });
});

describe("a connection that is lost", () => {
  test("ends the run, and the next one dials again", async () => {
    let cut = true;
    const answers = ({ name }: Sent): Scripted => {
      if (name !== "getData" || !cut) return "usual";
      cut = false;
      return "close";
    };
    const open = await session({ nodes: planted(), answers });
    expect((await refusalOf(open.run("get /a"))).message).toBe("The server closed the connection.");
    expect((await open.run("get /a")).rows).toHaveLength(1);
    expect(open.server.connections).toBe(2);
  });

  test("while a write is out leaves it to the user, for each write", async () => {
    for (const statement of WRITES) {
      // oxlint-disable-next-line no-await-in-loop -- one server after another.
      const open = await session({
        nodes: planted(),
        answers: ({ name }) => (READS.has(name) || name === "close" ? "usual" : "close"),
      });
      // oxlint-disable-next-line no-await-in-loop -- as above.
      expect(await refusalOf(open.run(statement))).toEqual({
        kind: "connection",
        message: `The server closed the connection. ${MAYBE}`,
      });
      // oxlint-disable-next-line no-await-in-loop -- as above.
      await open.run("get /a");
      expect(open.asked().filter((name) => !READS.has(name))).toHaveLength(1);
    }
  });

  test("between two pages leaves the second one where the first ended", async () => {
    const nodes = new Nodes();
    for (let at = 10; at < 50; at += 1) nodes.plant(`/${at}`);
    const open = await session({ nodes });
    await open.run("ls /", { limit: 15, offset: 0 });
    open.server.drop();
    await Bun.sleep(20);
    const { rows } = await open.run("ls /", { limit: 15, offset: 15 });
    expect(rows.map((row) => Number(row.name))).toEqual(Array.from({ length: 15 }, (_, at) => 25 + at));
  });
});

test("nothing of a sign-in, a value or a hash is in a failure or a caution, though the server says it", async () => {
  const secret = SIGN_IN.password;
  const access: readonly Entry[] = [[31, "digest", `${SIGN_IN.user}:a-hash-of-a-test`]];
  const nodes = planted()
    .plant("/closed", { access: [[0, "world", "anyone"]] })
    .plant("/own", { access });
  const state = STATE.replace("standalone", secret).replace("3.10.0-", `${secret}-`);
  const open = await session({ nodes, state }, { connection: SIGN_IN });
  const { provider, handle } = open;
  const said = [
    await provider.monitoring?.panel?.(handle, { panel: "overview" }, callContext()),
    await provider.testConnection?.check?.(handle, callContext()),
    await provider.health?.(handle, callContext()),
    await open.run("getAcl /own"),
    await open.run("whoami"),
    await refusalOf(open.run("get /closed")),
    await refusalOf(open.run("set /closed a-value-of-a-test")),
    await refusalOf(open.run(`set /a 'a-value-of-a-test`)),
  ];
  const text = JSON.stringify(said);
  expect(text).toContain("may not change /closed");
  for (const hidden of [secret, "a-hash-of-a-test", "a-value-of-a-test"]) expect(text).not.toContain(hidden);
});
