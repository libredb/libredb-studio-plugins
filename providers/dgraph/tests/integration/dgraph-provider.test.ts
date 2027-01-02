/**
 * The record as Studio calls it, over a server of this file: what each call asks for, and how a run, a page, a cancel
 * and a failure go. What two versions of Dgraph answer is in captured.test.ts.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { PASSWORD, USER } from "../helpers/credentials";
import { throwingEgress } from "../helpers/egress";
import {
  errorAnswer,
  type FakeServer,
  fakeServer,
  type Handler,
  LOGINS,
  OPENS,
  QUERIES,
  type Recorded,
  textOf,
  tokenAnswer,
} from "../helpers/fake-server";
import {
  callContext,
  type CallOptions,
  openContext,
  type Opening,
  readAll,
  refusalOf,
  served,
} from "../helpers/served";
import { SCHEMA } from "../helpers/store";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  // oxlint-disable-next-line no-await-in-loop -- a session is closed before its server is.
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const until = async (isSo: () => boolean): Promise<void> => {
  // oxlint-disable-next-line no-await-in-loop -- asked again only after it was not so.
  while (!isSo()) await Bun.sleep(1);
};

/** Answers a query of the package's own as a store does, and any other by `queries`. */
const queriesOf =
  (queries: Handler): Handler =>
  (request, response) => {
    const text = textOf(request);
    if (text === "schema {}") return { body: { data: SCHEMA } };
    const asked = /^schema\(pred: (?:\[(.+)\]|dgraph\.type)\) \{ type \}$/.exec(text);
    if (asked !== null) {
      const names = (asked[1] ?? "").split(", ").map((name) => name.slice(1, -1));
      return { body: { data: { schema: SCHEMA.schema.filter(({ predicate }) => names.includes(predicate)) } } };
    }
    return typeof queries === "function" ? queries(request, response) : queries;
  };

async function opened(
  queries: Handler = { body: { data: {} } },
  opening: Opening = {},
  more: Record<string, Handler> = {},
) {
  const server: FakeServer = await fakeServer({ ...OPENS, ...more, [QUERIES]: queriesOf(queries) });
  cleanups.push(() => server.close());
  const record = served();
  const { handle } = await record.open(openContext(server.port, opening));
  let isClosed = false;
  const close = async (): Promise<void> => {
    if (isClosed) return;
    isClosed = true;
    await record.close(handle, callContext());
  };
  cleanups.push(close);
  const execute = (
    statement: string,
    page: object = { limit: 501, offset: 0 },
    call: CallOptions & { runId?: string } = {},
  ) => {
    const { runId, ...options } = call;
    const request = { statement, page, ...(runId === undefined ? {} : { runId }) };
    return record.console.execute(handle, request as never, callContext(options));
  };
  const texts = () => server.requests.filter(({ target }) => target === QUERIES).map(textOf);
  return { server, record, handle, execute, texts, close };
}

const people = (count: number, from = 1) =>
  Array.from({ length: count }, (_, at) => ({ uid: `0x${(from + at).toString(16)}`, age: from + at }));
const AGES = "{ q(func: has(age)) { uid age } }";

describe("an open", () => {
  test("asks for what every store has, and nothing that reads a node", async () => {
    const { texts, server } = await opened();
    expect(texts()).toEqual(["schema(pred: dgraph.type) { type }"]);
    expect(server.requests).toHaveLength(1);
  });

  test("tells a refusal of Studio's egress service as it is, with nothing sent", async () => {
    const server = await fakeServer(OPENS);
    cleanups.push(() => server.close());
    const refusal = new Error("Studio refuses this address");
    const opening = served().open(openContext(server.port, { egress: throwingEgress(refusal) }));
    expect((await refusalOf(opening)).message).toBe(refusal.message);
    expect(server.requests).toEqual([]);
  });

  test("signs in first, and a wrong password is no connection", async () => {
    const { server } = await opened(undefined, { connection: USER }, { [LOGINS]: tokenAnswer("t1") });
    expect(server.asked()).toEqual([LOGINS, QUERIES]);
    const wrong = await fakeServer({
      [LOGINS]: errorAnswer("resolving login failed because invalid username or password"),
    });
    cleanups.push(() => wrong.close());
    const refused = await refusalOf(served().open(openContext(wrong.port, { connection: USER })));
    expect(refused.kind).toBe("authentication");
    expect(refused.message).not.toContain(PASSWORD);
    await until(() => wrong.sockets.open === 0);
  });

  test("without the egress service, or with a field that is wrong, dials nothing", async () => {
    const server = await fakeServer();
    cleanups.push(() => server.close());
    expect((await refusalOf(served().open(openContext(server.port, { egress: null })))).kind).toBe("config");
    const half = openContext(server.port, { connection: { user: "ann" } });
    expect((await refusalOf(served().open(half))).message).toBe("User needs a Password. Nothing was sent.");
    expect(server.sockets.dialled).toBe(0);
  });
});

describe("a run", () => {
  test("sends the text as it stands, after the question about its names", async () => {
    const { execute, texts } = await opened({ body: { data: { q: people(2) } } });
    const text = "# all\r\n{ q(func: has(age)) { uid age } }\n";
    const read = await readAll(await execute(text));
    expect(read).toEqual({ rows: people(2), warnings: [], rowCount: 2 });
    expect(texts().slice(1)).toEqual(["schema(pred: [<age>]) { type }", text]);
  });

  test("says which names Dgraph does not know, before the rows and on the first page alone", async () => {
    const { execute, texts } = await opened({ body: { data: { q: people(3) } } });
    const text = "{ q(func: has(age), orderasc: ages, first: 3) @filter(has(nope)) { uid age } }";
    const [warning = ""] = (await readAll(await execute(text))).warnings;
    expect(warning).toBe(
      "Dgraph knows no predicates ages, nope for this user. It answers no value of them, a filter by them finds nothing or is left out, and an order by them is left out, so there may be fewer rows, or more, than the query says.",
    );
    expect((await readAll(await execute(text, { limit: 1, offset: 1 }))).warnings).toEqual([]);
    expect(texts().filter((each) => each.startsWith("schema(pred: ["))).toHaveLength(1);
  });

  test("says that the offset of a block of has() needs a first beside it, on the first page alone", async () => {
    const { execute } = await opened({ body: { data: { q: people(3) } } });
    const text = "{ q(func: has(age), orderasc: age, offset: 1000) { uid age } }";
    expect((await readAll(await execute(text))).warnings).toEqual([
      "Dgraph is sure to keep to the offset of a block of has() only beside a first. Without one the block can give all of its nodes, or none. Add first: to the block.",
    ]);
    expect((await readAll(await execute(text, { limit: 1, offset: 1 }))).warnings).toEqual([]);
  });

  test("gives no credential in a sentence that repeats a name of the answer", async () => {
    const node = `{"data":{"q":[{${JSON.stringify(PASSWORD)}:1,${JSON.stringify(PASSWORD)}:2}]}}`;
    const { execute } = await opened(
      (_request, response) => {
        response.writeHead(200, { "content-type": "application/json" }).end(node);
        return undefined;
      },
      { connection: USER },
      { [LOGINS]: tokenAnswer("t1") },
    );
    const { message } = await refusalOf(execute(AGES));
    expect(message).toContain("twice in one node");
    expect(message).toContain("withheld");
    expect(message).not.toContain(PASSWORD.slice(0, 12));
  });

  test("names at most five of them", async () => {
    const { execute } = await opened();
    const text = "{ q(func: has(a1)) { a2 a3 a4 a5 a6 a7 } }";
    expect((await readAll(await execute(text))).warnings[0]).toContain("a1, a2, a3, a4, a5 and 2 more for this user");
    expect((await readAll(await execute("{ q(func: has(a1)) { age } }"))).warnings[0]).toStartWith(
      "Dgraph knows no predicate a1 for this user. It answers no value of it, a filter by it",
    );
  });

  test("is not sent where the question about its names fails", async () => {
    const { server, execute, texts } = await opened();
    server.answers.set(QUERIES, errorAnswer("rpc error: code = Unknown desc = no leader"));
    expect(await refusalOf(execute(AGES))).toMatchObject({ kind: "query", message: "no leader." });
    expect(texts()).toHaveLength(2);
  });

  test("says that an ordered block was cut", async () => {
    const { execute } = await opened({ body: { data: { q: people(1_000) } } });
    const { rows, warnings } = await readAll(
      await execute("{ q(func: has(age), orderasc: age) { uid age } }", { unlimited: true }),
    );
    expect(rows).toHaveLength(1_000);
    expect(warnings[0]).toStartWith("Dgraph gives at most 1,000 nodes to an ordered block that has no first");
  });

  test("of a page passes over the rows before it, and closes the answer behind its last", async () => {
    const { execute, server } = await opened({ body: { data: { q: people(2_000) } } });
    const answer = await execute(AGES, { limit: 3, offset: 500 });
    expect(answer.pageApplied).toBe(true);
    const { rows, rowCount } = await readAll(answer);
    expect(rows).toEqual(people(3, 501));
    expect(rowCount).toBeUndefined();
    expect(server.requests).toHaveLength(2);
  });

  test("that fails says where in the text", async () => {
    const text = "{\n  q(func: foo(age)) { uid }\n}";
    const { execute } = await opened(errorAnswer("line 2 column 8: Function name: foo is not valid."));
    expect(await refusalOf(execute(text))).toEqual({
      kind: "query",
      message: "Line 2, column 9: Function name: foo is not valid.",
      position: text.indexOf(": foo") + 1,
    });
  });

  test.each([
    ["", "The query is empty. Nothing was sent."],
    [" \n", "The query is empty. Nothing was sent."],
    [`#${"x".repeat(262_144)}`, "The query is longer than 256 KiB, the most this provider sends. Nothing was sent."],
    ["{ \ud800 }", "The query holds half of a character, which cannot be sent. Nothing was sent."],
  ])("of a text that cannot be sent is refused before", async (text, message) => {
    const { execute, server } = await opened();
    expect(await refusalOf(execute(text))).toEqual({ kind: "refused-before-send", outcome: "not-sent", message });
    expect(server.requests).toHaveLength(1);
  });
});

describe("the end of a run", () => {
  /** An answer that gives two rows and then waits, and tells when its connection is closed. */
  const waiting = () => {
    let closed = 0;
    const handler: Handler = (_request: Recorded, response) => {
      response.once("close", () => {
        closed += 1;
      });
      response.writeHead(200, { "content-type": "application/json" });
      response.write(`{"data":{"q":[{"uid":"0x1"},${`{"uid":"0x2"},`.repeat(600)}`);
      return undefined;
    };
    return { handler, closed: () => closed };
  };
  const PAGE = { unlimited: true };

  test.each(["cancel", "abort", "cancel, abort", "abort, cancel"])(
    "by %s closes the connection of its query",
    async (how) => {
      const { handler, closed } = waiting();
      const { execute, record, handle } = await opened(handler);
      const controller = new AbortController();
      const answer = await execute(AGES, PAGE, { signal: controller.signal, runId: "one" });
      const rest = refusalOf(readAll(answer));
      await Bun.sleep(5);
      for (const each of how.split(", ")) {
        if (each === "abort") controller.abort();
        // oxlint-disable-next-line no-await-in-loop -- the order of the two is what is looked at.
        else await record.console.cancel?.(handle, { runId: "one" }, callContext());
      }
      expect(await rest).toMatchObject({ kind: "cancelled" });
      await until(() => closed() === 1);
      expect(await record.console.cancel?.(handle, { runId: "one" }, callContext())).toEqual({ cancelled: false });
    },
  );

  test("by a cancel is confirmed, and another run goes on", async () => {
    const { handler } = waiting();
    const { execute, record, handle } = await opened(handler);
    const [one, two] = [await execute(AGES, PAGE, { runId: "one" }), await execute(AGES, PAGE, { runId: "two" })];
    expect(await record.console.cancel?.(handle, { runId: "one" }, callContext())).toEqual({ cancelled: true });
    expect(await refusalOf(readAll(one))).toMatchObject({ kind: "cancelled" });
    expect(await refusalOf(execute(AGES, PAGE, { runId: "two" }))).toMatchObject({ kind: "refused-before-send" });
    await two.results[0]?.close();
    expect(await record.console.cancel?.(handle, { runId: "two" }, callContext())).toEqual({ cancelled: false });
  });

  test("by its time names the time and a likely cause", async () => {
    const { execute } = await opened(() => undefined, { statementTimeoutMs: 1_000 });
    expect(await refusalOf(execute(AGES))).toMatchObject({
      kind: "timeout",
      message:
        "Dgraph did not answer within 1 second. Narrow the query or raise Query Timeout. Where every query waits, look whether the cluster has its Zero.",
    });
  }, 3_000);

  test("by the close of the session ends the reading too", async () => {
    const { handler, closed } = waiting();
    const { execute, close } = await opened(handler);
    const rest = refusalOf(readAll(await execute(AGES, PAGE)));
    await Bun.sleep(5);
    await close();
    expect(await rest).toMatchObject({ kind: "connection" });
    await until(() => closed() === 1);
  });
});

test("the tree, the panels, the health and the check ask for what they show", async () => {
  const more = {
    "GET /state": { body: { groups: { "1": { tablets: { "0-name": { onDiskBytes: "7" }, "0-dgraph.type": {} } } } } },
    "GET /debug/prometheus_metrics": { body: "dgraph_memory_inuse_bytes 5\n" },
  };
  const { record, handle, server } = await opened(undefined, {}, more);
  const tree = (request: object) => record.objects?.tree?.(handle, request as never, callContext());
  const container: string[] = [];
  expect(await tree({ action: "containers" })).toEqual({ containers: [] });
  expect(await tree({ action: "count", container })).toMatchObject({ counts: { type: { count: 2 } } });
  expect(await tree({ action: "list", container, kind: "edge" })).toMatchObject({
    objects: [{ name: "boss" }, { name: "friend" }],
  });
  expect(await tree({ action: "describe", kind: "edge", path: ["boss"] })).toMatchObject({
    detail: { path: ["boss"] },
  });
  expect(await tree({ action: "describeMany", container, kind: "type", limit: 1 })).toMatchObject({
    truncated: { limit: 1 },
  });
  const panel = (name: string) => record.monitoring?.panel?.(handle, { panel: name } as never, callContext());
  expect(await panel("tables")).toMatchObject({ tables: [{ tableName: "name", totalSizeBytes: 7 }] });
  expect(await panel("overview")).toMatchObject({ overview: { version: "v25.5.2", uptime: "1m 0s" } });
  expect(await record.health(handle, callContext())).toMatchObject({ description: "Dgraph v25.5.2" });
  expect(await record.testConnection?.check?.(handle, callContext())).toEqual({ cautions: [] });
  expect(new Set(server.asked())).toEqual(
    new Set([QUERIES, "GET /state", "GET /debug/prometheus_metrics", "GET /health"]),
  );
});

test("words of a refusal in the user's own text neither sign in anew nor send the query twice", async () => {
  const text = '{ q(func: eq(name, "code = Unauthenticated")) { name )';
  const { execute, server, texts } = await opened(
    errorAnswer(`while lexing ${text} at line 1 column 53: Unrecognized character in lexText: U+0029 ')'`),
    { connection: USER },
    { [LOGINS]: () => tokenAnswer("t1") },
  );
  await expect(execute(text)).rejects.toThrow("Line 1, column 54: Unrecognized character in lexText: U+0029 ')'.");
  expect(texts().filter((each) => each === text)).toHaveLength(1);
  expect(server.asked().filter((each) => each === LOGINS)).toHaveLength(1);
});

test("a token that runs out between two pages is replaced without a word", async () => {
  let good = "t1";
  let signIns = 0;
  const { execute, server } = await opened(
    undefined,
    { connection: USER },
    {
      [LOGINS]: () => tokenAnswer((good = `t${(signIns += 1)}`)),
    },
  );
  const answers = queriesOf({ body: { data: { q: people(4) } } }) as (...args: never[]) => never;
  const expired = errorAnswer("rpc error: code = Unauthenticated desc = Token is expired");
  server.answers.set(QUERIES, (request, response) =>
    request.headers["x-dgraph-accesstoken"] === good ? answers(request as never, response as never) : expired,
  );
  expect((await readAll(await execute(AGES, { limit: 2, offset: 0 }))).rows).toEqual(people(2));
  good = "another";
  expect((await readAll(await execute(AGES, { limit: 2, offset: 2 }))).rows).toEqual(people(2, 3));
  expect(signIns).toBe(2);
});
