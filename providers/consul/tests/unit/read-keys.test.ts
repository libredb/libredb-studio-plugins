/** The keys under a prefix: 32 at a time, in halves where an answer is too large, and one odd key ends nothing. */
import { describe, expect, test } from "bun:test";
import type { ServerResponse } from "node:http";
import type { ConsulServer, Recorded } from "../helpers/consul-server";
import { TOKEN } from "../helpers/credentials";
import { session } from "../helpers/session";

const many = (count: number, value = "v") =>
  Object.fromEntries(Array.from({ length: count }, (_, at) => [`k/${String(at).padStart(3, "0")}`, value]));
const ALL = { unlimited: true } as const;

/** How many keys each read asked for. */
const reads = ({ requests }: ConsulServer) =>
  requests.filter(({ path }) => path === "/v1/txn").map(({ verbs }) => verbs.length);

const keysOf = ({ text }: Recorded): readonly string[] =>
  (JSON.parse(text) as { KV: { Key: string } }[]).map(({ KV }) => KV.Key);

test("33 keys are two reads, each with its value and its figures", async () => {
  const { run, server } = await session({ keys: many(33) });
  server.seed("k/032", "last", { flags: "18446744073709551615", lock: 2, session: "s" });
  const { rows, notices, end } = await run("kv get -recurse k/", ALL);
  expect(rows).toHaveLength(33);
  expect(rows[0]).toMatchObject({ key: "k/000", value: "v", encoding: "utf8", flags: 0 });
  expect(rows[32]).toMatchObject({ value: "last", flags: "18446744073709551615", lockIndex: 2, session: "s" });
  expect([reads(server), notices, end]).toEqual([[32, 1], [], { rowCount: 33 }]);
});

test("a key that is gone since it was listed is left out, and one that may not be read stands alone", async () => {
  const open = await session({ keys: { a: "1", b: "2", c: "3" } });
  open.server.take = ({ path }) => {
    if (path !== "/v1/txn") return undefined;
    open.server.store.delete("a");
    open.server.hidden.add("b");
    return undefined;
  };
  const { rows, notices } = await open.run("kv get -recurse");
  expect(rows).toEqual([
    expect.objectContaining({ key: "b", value: null, encoding: "not readable", modifyIndex: null }),
    expect.objectContaining({ key: "c", value: "3" }),
  ]);
  expect(notices).toEqual(["Some keys may not be read by this token."]);
});

test("a name that is no text stands without a value", async () => {
  const open = await session({ keys: { a: "1" } });
  open.server.take = ({ path }) => (path === "/v1/kv/" ? { body: ["a", "\ufffd"] } : undefined);
  const { rows, notices } = await open.run("kv get -recurse");
  expect(rows.map(({ key, encoding }) => [key, encoding])).toEqual([
    ["a", "utf8"],
    ["\ufffd", "not readable"],
  ]);
  expect(notices).toEqual(["Some keys have names that are no text, and Studio cannot read them."]);
});

test("where an answer holds the token, the one key is found and the others stand", async () => {
  const { run } = await session({ keys: { ...many(40), "k/017": `x ${TOKEN}` } });
  const { rows, notices } = await run("kv get -recurse k/");
  expect(rows.filter(({ encoding }) => encoding !== "utf8").map(({ key }) => key)).toEqual(["k/017"]);
  expect([rows.length, notices]).toEqual([
    40,
    ["Some values hold the ACL token of this connection, and are not shown."],
  ]);
});

test("a part ends at 16 MiB of what its rows hold in memory, which is more than what arrived", async () => {
  // Text of one byte each arrives as 4/3 and is held as 2 bytes a character.
  const { run, server } = await session({ keys: many(96, "x".repeat(150_000)) });
  expect((await run("kv get -recurse k/", { limit: 96, offset: 0 })).rows).toHaveLength(96);
  const targets = server.requests.map(({ path }) => path).filter((path) => path !== "/v1/agent/version");
  const between = targets.lastIndexOf("/v1/kv/k/") - targets.indexOf("/v1/kv/k/");
  expect(between).toBe(3);
});

describe("an answer above the bound", () => {
  const LARGE = Buffer.alloc(33 * 1_048_576, " ");
  /** Refuses every read of more than `most` keys, and any that names one of `never`, with 33 MiB. */
  const large =
    (most: number, never: readonly string[] = []) =>
    (request: Recorded, response: ServerResponse) => {
      if (request.path !== "/v1/txn") return undefined;
      const keys = keysOf(request);
      if (keys.length <= most && !keys.some((key) => never.includes(key))) return undefined;
      response.writeHead(200);
      response.end(LARGE);
      return null;
    };

  test("is asked for again with half of its keys, and with more behind a small one", async () => {
    const { run, server } = await session({ keys: many(40), take: large(8) });
    expect((await run("kv get -recurse k/", ALL)).rows).toHaveLength(40);
    expect(reads(server)).toEqual([32, 16, 8, 16, 8, 16, 8, 16, 8, 8]);
  });

  test("of one key alone is a row without a value", async () => {
    const { run } = await session({ keys: many(5), take: large(32, ["k/003"]) });
    const { rows, notices } = await run("kv get -recurse k/");
    expect(rows.filter(({ encoding }) => encoding !== "utf8").map(({ key }) => key)).toEqual(["k/003"]);
    expect(notices).toEqual(["Some values are larger than 32 MiB, the most one request may take, and are not shown."]);
  });

  test("counts for the run, whose rows end behind the last key that was read", async () => {
    const take = large(32, ["k/003", "k/004"]);
    const { run } = await session({ keys: many(5), take, total: { mib: 100, parts: 1_000_000 } });
    const first = await run("kv get -recurse k/");
    expect(first.rows.map(({ key, encoding }) => [key, encoding])).toEqual([
      ["k/000", "utf8"],
      ["k/001", "utf8"],
      ["k/002", "utf8"],
      ["k/003", "not readable"],
    ]);
    expect(first.end).toEqual({ boundApplied: true });
    expect(first.notices.at(-1)).toBe(
      "The rows end here. The answers to this call are larger than 100 MiB together, the most it may take. Load more goes on.",
    );
    const second = await run("kv get -recurse k/", { limit: 500, offset: 4 });
    expect(second.rows.map(({ key }) => key)).toEqual(["k/004"]);
  });

  test("of the one key that was asked for names it", async () => {
    const { run } = await session({ keys: many(1), take: large(0) });
    await expect(run("kv get k/000")).rejects.toThrow(
      "The value of k/000 is larger than 32 MiB, the most one request may take.",
    );
  });
});

test("a value is cut in its cell, and the notice says so", async () => {
  const { run } = await session({ keys: { a: "x".repeat(262_145) } });
  for (const statement of ["kv get a", "kv get -recurse"]) {
    // oxlint-disable-next-line no-await-in-loop -- one run after another.
    const { rows, notices } = await run(statement);
    expect(rows[0]?.value).toHaveLength(262_144);
    expect(notices).toEqual(["Values were cut at 256 KiB."]);
  }
});

test("a part ends at 16 MiB of answers although its rows are cut, and the next one goes on behind its last row", async () => {
  const { run, server } = await session({ keys: many(48, "x".repeat(800_000)) });
  const { rows } = await run("kv get -recurse k/", ALL);
  expect(rows.map(({ key }) => key)).toEqual(Object.keys(many(48)));
  // The names are listed again for each part.
  expect(server.requests.filter(({ path }) => path === "/v1/kv/k/")).toHaveLength(3);
});
