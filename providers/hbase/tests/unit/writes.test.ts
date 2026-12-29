/** The two writes: what is asked before them, what is sent, that it is sent once, and what a stop is told. */
import { describe, expect, test } from "bun:test";
import { MAY_HAVE_RUN } from "../../src/errors";
import { MARKED, type TakeOver } from "../helpers/hbase-server";
import { callContext, refusalOf } from "../helpers/served";
import { session, type TestSession } from "../helpers/session";
import { until } from "../helpers/until";

const PUT = "put 'orders', 'r', 'd:q', 'v'";
const DELETE = "deleteall 'orders', 'r'";
const isWrite = ({ method }: { readonly method: string }) => method !== "GET";
const onWrite =
  (take: TakeOver): TakeOver =>
  (request, response) =>
    isWrite(request) ? take(request, response) : undefined;
const cancel = ({ provider, handle }: TestSession) =>
  provider.console?.cancel?.(handle, { runId: "one" }, callContext());

const seeded = (more = {}) => session({ seed: (server) => server.seed("orders", "r", "d:q", "old", "100"), ...more });

test("a put looks at its table, then writes the one cell it names", async () => {
  const open = await seeded();
  const { rows, end } = await open.run(`put 'shop:orders', "\\x00/*", 'd:q', 'it\\'s', 9223372036854775806`);
  expect(rows).toEqual([{ row: '"\\x00/*"', column: "d:q", status: "written" }]);
  expect(end).toEqual({ rowCount: 1 });
  const filter = Buffer.from("KeyOnlyFilter()").toString("base64url");
  expect(open.asked()).toEqual([
    "GET /shop%3Aorders/schema",
    `GET /shop%3Aorders/*?limit=1&batchsize=1&startrow=%00%2F*&filter_b64=${filter}`,
    "POST /shop%3Aorders/AC8q?e=b64url",
  ]);
  expect(open.server.tables.get("shop:orders")?.cells).toEqual([
    {
      row: Buffer.from("\0/*"),
      family: Buffer.from("d"),
      qualifier: Buffer.from("q"),
      timestamp: "9223372036854775806",
      value: Buffer.from("it's"),
    },
  ]);
});

describe("a deleteall", () => {
  const KEYS = ["\0", "\xff", "/", "*", ",", "%", "?", "r", "r*", "r/", "r,r", "'", '"', "\\", "r\0"];
  const quoted = (key: string) =>
    `"${[...Buffer.from(key, "latin1")].map((byte) => `\\x${byte.toString(16).padStart(2, "0")}`).join("")}"`;

  test("takes the row it names and no other", async () => {
    const open = await session();
    const all = () => new Set(open.server.tables.get("orders")?.cells.map(({ row }) => row.toString("latin1")));
    for (const key of KEYS)
      for (const column of ["d:a", "e:b"]) open.server.seed("orders", Buffer.from(key, "latin1"), column, "v");
    const left = new Set(KEYS);
    for (const key of KEYS) {
      // oxlint-disable-next-line no-await-in-loop -- one deletion after another.
      expect((await open.run(`deleteall 'orders', ${quoted(key)}`)).rows).toHaveLength(1);
      left.delete(key);
      expect(all()).toEqual(left);
    }
    expect(open.server.writes()).toBe(KEYS.length);
  });

  test("of a family and of a column takes these alone", async () => {
    const open = await session();
    const { server, run } = open;
    for (const column of ["d:", "d:a", "d:b", "e:a"]) server.seed("orders", "r", column, "v");
    const left = () => server.tables.get("orders")?.cells.map(({ family, qualifier }) => `${family}:${qualifier}`);
    expect((await run("deleteall 'orders', 'r', 'd:'")).rows).toEqual([{ row: "r", column: "d:", status: "deleted" }]);
    expect(left()).toEqual(["d:a", "d:b", "e:a"]);
    await run("deleteall 'orders', 'r', 'd:b'");
    expect(left()).toEqual(["d:a", "e:a"]);
    expect((await run("deleteall 'orders', 'r', 'd'")).rows).toEqual([{ row: "r", column: "d", status: "deleted" }]);
    expect(left()).toEqual(["e:a"]);
    expect((await run("deleteall 'orders', 'r'")).rows).toEqual([{ row: "r", column: null, status: "deleted" }]);
    expect(left()).toEqual([]);
  });
});

test("a table that is not there, has no such family or cannot be read is told before the write", async () => {
  const open = await seeded();
  const refused = async (text: string) => (await refusalOf(open.run(text))).message;
  expect(await refused("put 'gone', 'r', 'd:q', 'v'")).toBe("There is no table of this name. Nothing was written.");
  for (const text of ["put 'orders', 'r', 'x:q', 'v'", "deleteall 'orders', 'r', 'x'"]) {
    // oxlint-disable-next-line no-await-in-loop -- one write after another.
    expect(await refused(text)).toContain("no such column family");
  }
  (open.server.tables.get("orders") as { disabled?: boolean }).disabled = true;
  for (const text of [PUT, DELETE]) {
    // oxlint-disable-next-line no-await-in-loop -- one write after another.
    const message = await refused(text);
    expect(message).toStartWith("The server could not read this table.");
    expect(message).toEndWith("Nothing was written.");
  }
  expect(open.server.writes()).toBe(0);
});

test("a write is refused before the look where its address is too long", async () => {
  const open = await seeded();
  const refused = await refusalOf(open.run(`deleteall 'orders', '${"r".repeat(12_500)}'`));
  expect(refused).toMatchObject({ kind: "refused-before-send", outcome: "not-sent" });
  expect(open.asked()).toEqual([]);
});

test("a write that is refused, cut off or answered late is sent once", async () => {
  const cases: readonly (readonly [TakeOver, string])[] = [
    [() => ({ status: 503, body: MARKED }), MAY_HAVE_RUN],
    [() => ({ status: 500, body: MARKED }), MAY_HAVE_RUN],
    [() => ({ status: 404, body: `Not found\r\n${MARKED}` }), "Nothing was written."],
    [() => ({ status: 400, body: `Bad request\r\n${MARKED}` }), "Nothing was written."],
    [() => ({ status: 403, body: `Forbidden\r\n${MARKED}` }), "Nothing was written."],
    [() => ({ status: 403, body: MARKED }), MAY_HAVE_RUN],
    [(_, response) => (response.destroy(), null), MAY_HAVE_RUN],
  ];
  for (const text of [PUT, DELETE]) {
    for (const [take, end] of cases) {
      // oxlint-disable-next-line no-await-in-loop -- one server after another.
      const open = await seeded();
      open.server.take = onWrite(take);
      // oxlint-disable-next-line no-await-in-loop -- as above.
      const { message } = await refusalOf(open.run(text));
      expect(message).toEndWith(end);
      expect(message).not.toContain(MARKED);
      // oxlint-disable-next-line no-await-in-loop -- as above.
      await Bun.sleep(10);
      expect(open.server.writes()).toBe(1);
    }
  }
});

describe("a run that is stopped", () => {
  test.each([PUT, DELETE])("during the look sends no write: %s", async (text) => {
    for (const place of ["/default%3Aorders/schema", "/default%3Aorders/*"]) {
      // oxlint-disable-next-line no-await-in-loop -- one server after another.
      const open = await seeded();
      open.server.take = ({ path }) => (path === place ? null : undefined);
      const run = refusalOf(open.run(text, undefined, "one"));
      // oxlint-disable-next-line no-await-in-loop -- as above.
      await until(() => open.server.requests.at(-1)?.path === place);
      // oxlint-disable-next-line no-await-in-loop -- as above.
      await cancel(open);
      // oxlint-disable-next-line no-await-in-loop -- as above.
      expect(await run).toEqual({
        kind: "cancelled",
        message: "The request was cancelled. Nothing was written.",
      });
      // oxlint-disable-next-line no-await-in-loop -- as above.
      await Bun.sleep(20);
      expect(open.server.writes()).toBe(0);
    }
  });

  test.each([
    [200, "", "The run was stopped, and the write was carried out."],
    [403, `Forbidden\r\n${MARKED}`, "The run was stopped, and the server refused the write."],
    [404, `Not found\r\n${MARKED}`, "The run was stopped, and the server refused the write."],
    [403, MARKED, `The run was stopped. ${MAY_HAVE_RUN}`],
    [503, MARKED, `The run was stopped. ${MAY_HAVE_RUN}`],
  ])("tells the answer to a write that is out: %d %j", async (status, body, message) => {
    for (const text of [PUT, DELETE]) {
      // oxlint-disable-next-line no-await-in-loop -- one server after another.
      const open = await seeded();
      const release = Promise.withResolvers<void>();
      open.server.take = onWrite(() => release.promise.then(() => ({ status, body })));
      const run = refusalOf(open.run(text, undefined, "one"));
      // oxlint-disable-next-line no-await-in-loop -- as above.
      await until(() => open.server.writes() === 1);
      // oxlint-disable-next-line no-await-in-loop -- as above.
      await cancel(open);
      release.resolve();
      // oxlint-disable-next-line no-await-in-loop -- as above.
      expect(await run).toEqual({ kind: "cancelled", message });
      expect(open.server.writes()).toBe(1);
    }
  });

  test("says that it is not known where the connection ends", async () => {
    const open = await seeded();
    const cut: { end?: () => void } = {};
    open.server.take = onWrite((_, response) => {
      cut.end = () => response.destroy();
      return null;
    });
    const run = refusalOf(open.run(PUT, undefined, "one"));
    await until(() => cut.end !== undefined);
    await cancel(open);
    cut.end?.();
    expect(await run).toEqual({ kind: "cancelled", message: `The run was stopped. ${MAY_HAVE_RUN}` });
  });
});

test("a row whose address is a word of the server's is written, read and deleted", async () => {
  const open = await seeded();
  for (const word of ["regions", "multiget", "multigetAAAA"]) {
    const bytes = Buffer.from(word, "base64url");
    const row = `"${[...bytes].map((byte) => `\\x${byte.toString(16).padStart(2, "0")}`).join("")}"`;
    // oxlint-disable-next-line no-await-in-loop -- one command after another.
    await open.run(`put 'orders', ${row}, 'd:q', 'v'`);
    // oxlint-disable-next-line no-await-in-loop -- as above.
    expect((await open.run(`get 'orders', ${row}`)).rows).toHaveLength(1);
    // oxlint-disable-next-line no-await-in-loop -- as above.
    await open.run(`deleteall 'orders', ${row}`);
    // oxlint-disable-next-line no-await-in-loop -- as above.
    expect((await open.run(`get 'orders', ${row}`)).rows).toEqual([]);
  }
});
