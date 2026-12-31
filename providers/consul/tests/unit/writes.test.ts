/** The three writes: what is told of each, what the server refuses, and what is known where the run was stopped. */
import { describe, expect, test } from "bun:test";
import { unsent } from "../../src/errors";
import { write } from "../../src/writes";
import type { Answer } from "../helpers/consul-server";
import { callContext, refusalOf } from "../helpers/served";
import { session, type TestSession } from "../helpers/session";
import { until } from "../helpers/until";

const MAYBE = "The write may have been carried out. Read the keys before you send it again.";

describe("a put", () => {
  test("says whether the key was there", async () => {
    const { run, server, asked } = await session();
    const first = await run("kv put a one");
    expect(first.rows).toEqual([{ key: "a", created: true, flags: 0, modifyIndex: server.store.get("a")?.modify }]);
    expect((await run("kv put a one")).rows[0]).toMatchObject({ created: false });
    expect([String(server.store.get("a")?.value), asked()]).toEqual(["one", ["PUT /v1/txn", "PUT /v1/txn"]]);
  });

  test("without -flags says which flags it took away", async () => {
    const { run, server } = await session();
    server.seed("a", "1", { flags: "18446744073709551615" });
    expect((await run("kv put a 2")).notices).toEqual([
      "The flags of this key were 18446744073709551615 and are 0 now. Write them with -flags.",
    ]);
    const kept = await run("kv put -flags=18446744073709551615 a 3");
    expect([kept.rows[0]?.flags, kept.notices]).toEqual(["18446744073709551615", []]);
  });

  test("with -cas writes only over the index it names", async () => {
    const { run, server } = await session({ keys: { a: "1" } });
    const refused = await refusalOf(run("kv put -cas -modify-index=1 a 2"));
    expect(refused.kind).toBe("query");
    expect(String(server.store.get("a")?.value)).toBe("1");
    await run(`kv put -cas -modify-index=${server.store.get("a")?.modify} a 2`);
    expect(String(server.store.get("a")?.value)).toBe("2");
    expect((await run("kv put -cas -modify-index=0 new x")).rows[0]?.created).toBe(true);
  });
});

describe("a delete", () => {
  test("says whether the key was there", async () => {
    const { run, server } = await session({ keys: { a: "1", ab: "2" } });
    expect((await run("kv delete a")).rows).toEqual([{ key: "a", deleted: true }]);
    expect((await run("kv delete a")).rows).toEqual([{ key: "a", deleted: false }]);
    expect([...server.store.keys()]).toEqual(["ab"]);
  });

  test("under a prefix takes every key that begins with it, and says that none are counted", async () => {
    const { run, server } = await session({ keys: { "app/x": "1", apple: "2", b: "3" } });
    const { rows, notices } = await run("kv delete -recurse app");
    expect([rows, notices]).toEqual([
      [{ prefix: "app", status: "deleted" }],
      ["Consul does not say how many keys there were."],
    ]);
    expect([...server.store.keys()]).toEqual(["b"]);
  });

  test("under a prefix is done only where the server says so in its own form", async () => {
    const other = '{"KV":{"Key":"zz","Flags":0,"ModifyIndex":3,"Value":null}}';
    const bodies = ["{}", "null", "[]", '{"Results":null,"Errors":null}', '{"Results":[]}'];
    for (const body of [...bodies, '{"Results":[],"Errors":[]}', `{"Results":[${other}],"Errors":null}`]) {
      // oxlint-disable-next-line no-await-in-loop -- one session after another.
      const open = await session({ take: () => ({ body }) });
      // oxlint-disable-next-line no-await-in-loop -- as above.
      expect(await refusalOf(open.run("kv delete -recurse app"))).toEqual({
        kind: "connection",
        message: `The server's answer is not one of Consul. Check Host and Port. ${MAYBE}`,
      });
    }
  });

  test("of a name with / in front says why it was not there", async () => {
    const { run, server } = await session({ keys: { "app/a": "1", "/b": "2" } });
    const { rows, notices } = await run("kv delete /app/a");
    expect([rows, notices]).toEqual([
      [{ key: "/app/a", deleted: false }],
      ["The consul command leaves out a / in front of a key, and here it is a part of it."],
    ]);
    expect((await run("kv delete /b")).notices).toEqual([]);
    expect([...server.store.keys()]).toEqual(["app/a"]);
  });

  test("under no prefix is refused before anything is sent", async () => {
    const open = await session({ keys: { a: "1" } });
    for (const statement of ["kv delete -recurse", "kv delete -recurse ''"]) {
      // oxlint-disable-next-line no-await-in-loop -- one refusal after another.
      expect((await refusalOf(open.run(statement))).kind).toBe("refused-before-send");
    }
    expect(open.asked()).toEqual([]);
  });
});

test("a write is not repeated by a later page", async () => {
  const open = await session();
  await open.run("kv put a 1", { limit: 1, offset: 0 });
  expect((await open.run("kv put a 1", { limit: 1, offset: 1 })).rows).toEqual([]);
  expect(open.server.writes()).toBe(1);
});

test("an answer that does not name the key leaves the write open", async () => {
  const body = { Results: [], Errors: null };
  const open = await session({ take: () => ({ body }) });
  for (const statement of ["kv put a 1", "kv delete a"]) {
    // oxlint-disable-next-line no-await-in-loop -- one run after another.
    expect(await refusalOf(open.run(statement))).toEqual({
      kind: "connection",
      message: `The server's answer is not one of Consul. Check Host and Port. ${MAYBE}`,
    });
  }
  expect(open.server.writes()).toBe(2);
});

const ORDERS = {
  "a cancel alone": ["cancel"],
  "an abort alone": ["abort"],
  "an abort, then a cancel": ["abort", "cancel"],
  "a cancel, then an abort": ["cancel", "abort"],
} as const;

describe.each(Object.entries(ORDERS))("a run stopped by %s", (_name, order) => {
  /** Runs `statement` and stops it once the server has its request, or at once. */
  async function stopped(open: TestSession, statement: string, when: "sent" | "at once") {
    const before = open.server.requests.length;
    const stop = new AbortController();
    const refused = refusalOf(open.run(statement, { unlimited: true }, "one", stop.signal));
    if (when === "sent") await until(() => open.server.requests.length > before);
    for (const step of order) {
      if (step === "abort") stop.abort();
      // oxlint-disable-next-line no-await-in-loop -- the order is what is tested.
      else await open.provider.console?.cancel?.(open.handle, { runId: "one" }, callContext());
    }
    return refused;
  }
  const afterwards = async (answer?: Answer): Promise<Answer> => {
    await Bun.sleep(30);
    return answer ?? {};
  };

  test("a read ends at once", async () => {
    const open = await session({ take: () => null });
    const started = performance.now();
    expect((await stopped(open, "kv get -recurse", "sent")).kind).toBe("cancelled");
    expect(performance.now() - started).toBeLessThan(1_000);
  });

  test("a write that was carried out is told as such", async () => {
    const body = '{"Results":[{"KV":{"Key":"a","Value":null,"Flags":0,"ModifyIndex":0}}],"Errors":null}';
    const open = await session({ take: () => afterwards({ body }) });
    expect(await stopped(open, "kv delete a", "sent")).toEqual({
      kind: "cancelled",
      message: "The run was stopped, and the write was carried out.",
    });
    expect(open.server.writes()).toBe(1);
  });

  test("a write with an answer that is not Consul's stays open", async () => {
    const open = await session({ take: () => afterwards({ body: "{}" }) });
    for (const statement of ["kv put a 1", "kv delete a", "kv delete -recurse a"]) {
      // oxlint-disable-next-line no-await-in-loop -- one run after another.
      expect(await stopped(open, statement, "sent")).toEqual({
        kind: "cancelled",
        message: `The run was stopped. ${MAYBE}`,
      });
    }
  });

  test("a write the server refused is told with its refusal", async () => {
    const open = await session({ take: () => afterwards({ status: 403, body: "Permission denied" }) });
    const { kind, message } = await stopped(open, "kv put a 1", "sent");
    expect(kind).toBe("cancelled");
    expect(message).toStartWith("The run was stopped, and the server refused the write. This token");
  });

  test("a write whose connection is lost stays open", async () => {
    const open = await session({
      take: (_, response) => {
        setTimeout(() => response.destroy(), 30);
        return null;
      },
    });
    expect(await stopped(open, "kv delete -recurse a", "sent")).toEqual({
      kind: "cancelled",
      message: `The run was stopped. ${MAYBE}`,
    });
    expect(open.server.requests.filter(({ verbs }) => verbs.includes("delete-tree"))).toHaveLength(1);
  });

  test("a write that has not left is never sent", async () => {
    const open = await session();
    expect(await stopped(open, "kv put a 1", "at once")).toEqual({
      kind: "cancelled",
      message: "The request was cancelled. Nothing was written.",
    });
    await Bun.sleep(50);
    expect(open.server.writes()).toBe(0);
  });

  test("and the session goes on, with the name of the run free again", async () => {
    const open = await session({ keys: { a: "1" }, take: () => afterwards() });
    await stopped(open, "kv get a", "at once");
    open.server.take = undefined;
    expect((await open.run("kv get a", undefined, "one")).rows).toHaveLength(1);
  });
});

test("a write that was stopped before it was sent is told as not sent, and never as refused by the server", async () => {
  const command = { name: "kv put", key: "a", value: Buffer.from("1"), writes: true } as const;
  const cancelled = unsent("cancelled", "The request was cancelled.", true);
  await expect(write(() => Promise.reject(cancelled), command, AbortSignal.abort())).rejects.toBe(cancelled);
  expect(cancelled.message).toBe("The request was cancelled. Nothing was written.");
});
