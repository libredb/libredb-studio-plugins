/**
 * The whole record as Studio's host reaches it, over a server that replays what QuestDB was captured to answer and
 * answers what a test scripts: the open, a run with its page, the gate before it, every way a run ends, and the calls
 * of the tree and the panels.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { ServerResponse } from "node:http";
import { setTimeout as pause } from "node:timers/promises";
import { type ExecuteRequest, staysTextWarning } from "@libredb/provider-sdk/calls";
import type { ServedHandle } from "@libredb/provider-sdk/testing";
import { capturedAnswers, VERSIONS } from "../helpers/captures";
import { BASIC, PASSWORD } from "../helpers/credentials";
import { loopbackEgress } from "../helpers/egress";
import {
  errorAnswer,
  type FakeServer,
  fakeServer,
  FUNCTIONS,
  type Handler,
  isKind,
  isRead,
  markOf,
  settings,
  table,
} from "../helpers/fake-server";
import { callContext, openContext, type Opening, pull, readAll, refusalOf, served } from "../helpers/served";

const record = served();
let server: FakeServer;
const handles: ServedHandle[] = [];

beforeEach(async () => {
  server = await fakeServer();
});
afterEach(async () => {
  await Promise.all(handles.splice(0).map((handle) => record.close(handle, callContext())));
  await server.close();
});

async function open(opening: Opening = {}): Promise<ServedHandle> {
  const { handle } = await record.open(openContext(server.port, opening));
  handles.push(handle);
  return handle;
}
const guarded = (opening: Opening = {}) => open({ ...opening, policy: { refuseWrites: true } });

const ALL = { unlimited: true } as const;
const run = (
  handle: ServedHandle,
  statement: string,
  more: Partial<ExecuteRequest> = {},
  call: Parameters<typeof callContext>[0] = {},
) => record.console.execute(handle, { statement, page: ALL, ...more } as ExecuteRequest, callContext(call));

/** Writes the head of a list and its first row, and leaves the rest to come. */
const HEAD = '{"query":"q","columns":[{"name":"x","type":"INT"}],"timestamp":-1,"dataset":[[1]';
const streaming =
  (then?: (response: ServerResponse) => void): Handler =>
  (_, response) => {
    response.writeHead(200, { "content-type": "application/json" });
    response.write(`${HEAD},`);
    then?.(response);
    return undefined;
  };
const silent: Handler = () => undefined;

describe.each(VERSIONS)("QuestDB %s", (version) => {
  beforeEach(() => {
    for (const [name, answer] of Object.entries(capturedAnswers(version))) server.answers.set(name, answer);
  });

  test("opens, and answers its health, tree, sources, panels and cautions", async () => {
    const handle = await open();
    expect((await record.health(handle, callContext())).description).toBe(`QuestDB ${version}`);
    const tree = (request: object) => record.objects?.tree?.(handle, request as never, callContext());
    expect(await tree({ action: "containers" })).toEqual({ containers: [] });
    expect(await tree({ action: "count", container: [] })).toMatchObject({ counts: { table: { count: 7 } } });
    expect(await tree({ action: "list", container: [], kind: "view" })).toMatchObject({ objects: [{}, {}] });
    expect(await tree({ action: "describe", path: ["plain"], kind: "table" })).toMatchObject({
      detail: { columns: [{ name: "id" }, { name: "name" }] },
    });
    expect(await tree({ action: "describeMany", container: [], kind: "table" })).toMatchObject({
      details: Array.from({ length: 7 }, () => ({})),
    });
    const source = await record.objects?.source?.(handle, { path: ["trades"], kind: "table" }, callContext());
    expect(source?.parts.map(({ id }) => id)).toEqual(["definition", "state", "partitions"]);
    const panel = (request: object) => record.monitoring?.panel?.(handle, request as never, callContext());
    expect(await panel({ panel: "overview" })).toMatchObject({ overview: { version, tableCount: 7 } });
    expect(await panel({ panel: "tables" })).toHaveProperty("tables");
    expect(await panel({ panel: "activeSessions", limit: 50 })).toEqual({ activeSessions: [] });
    expect(await record.testConnection?.check?.(handle, callContext())).toEqual({ cautions: [] });
  });

  test("runs a read on a read-only connection with exact values, and refuses a write unsent", async () => {
    const handle = await guarded();
    server.answers.set("validate select * from types", isRead);
    const answer = await run(handle, "select * from types");
    expect((await pull(answer)).rows[0]).toContain("9007199254740993");
    expect(answer.warnings?.[0]?.message).toStartWith("bin is binary");
    expect(await refusalOf(run(handle, "drop table plain"))).toEqual({
      kind: "refused-before-send",
      outcome: "not-sent",
      message:
        "DROP is not a read, and this connection is read-only: turn off Read-only in its settings to run it. Nothing was run.",
    });
    expect(server.executed()).toEqual(["select * from types"]);
    // The list of functions is asked for once a session.
    expect(server.requests.filter(({ sql }) => sql === FUNCTIONS)).toHaveLength(1);
  });
});

describe("an open", () => {
  test("is refused for a wrong password, without it in the refusal", async () => {
    server.answers.set("exec SELECT 1", { status: 401, body: `Unauthorized ${BASIC} ${PASSWORD}` });
    const { kind, message } = await refusalOf(record.open(openContext(server.port)));
    expect(kind).toBe("authentication");
    expect(message).not.toContain(PASSWORD);
    await pause(30);
    expect(server.sockets.open).toBe(0);
  });

  test("is refused where another server answers, and without the egress service", async () => {
    server.answers.set("settings", { body: { hello: "world" } });
    expect((await refusalOf(record.open(openContext(server.port)))).message).toBe(
      "The answer is not one of QuestDB. Check Host and Port.",
    );
    const { requests } = server;
    const before = requests.length;
    expect((await refusalOf(record.open(openContext(server.port, { egress: null })))).kind).toBe("config");
    expect(requests).toHaveLength(before);
  });

  test("bounds the answers to one call together, and tells the tables whose columns were read by then", async () => {
    server.answers.set("exec", ({ sql = "" }) =>
      sql.includes("FROM tables()")
        ? table(
            ["table_name STRING", "table_type STRING"],
            Array.from({ length: 12 }, (_, at) => [`t${at}`, "T"]),
          )
        : {
            body: {
              ...(table(["column STRING", "type STRING"], [["a", "INT"]]).body as object),
              query: "x".repeat(5 * 1_048_576),
            },
          },
    );
    const request = { action: "describeMany", container: [], kind: "table" } as const;
    expect(await record.objects?.tree?.(await open(), request as never, callContext())).toMatchObject({
      details: Array.from({ length: 6 }, () => ({ columns: [{ name: "a" }] })),
      truncated: { limit: 6 },
    });
  });

  test("tells what Test Connection found", async () => {
    server.answers.set("settings", settings({ "release.version": "11.0.0", "acl.enabled": undefined }));
    const { cautions = [] } = (await record.testConnection?.check?.(await open(), callContext())) ?? {};
    expect(cautions.map(({ id }) => id)).toEqual(["version-not-tested", "no-sign-in"]);
  });
});

describe("a run", () => {
  const ONE_ONLY = "QuestDB takes one statement in a request. Run them one by one. Nothing was sent.";

  test.each([
    "select * from t limit -10",
    "select ts, avg(x) from t sample by 1h",
    "t latest on ts partition by s",
    "t asof join u",
    "t",
    "declare @a := 5 select @a",
    "select 'a' -- the end",
    "  select 1 ;  ",
    "select ';' ; -- the end; of it",
  ])("sends the text as typed behind its mark: %s", async (statement) => {
    server.answers.set(`exec ${statement}`, table(["x INT"], [[1]]));
    const handle = await open();
    await readAll(await run(handle, statement, { page: { limit: 50, offset: 100 } }));
    const sent = server.requests.at(-1);
    expect(sent?.sent).toBe(`${markOf(sent?.sent)}${statement}`);
    expect(markOf(sent?.sent)).not.toBe("");
    expect(sent?.params.limit).toBe("101,150");
  });

  test("pages, plans, and states its rows where they are all of them", async () => {
    server.answers.set("exec t", table(["x INT"], [[1], [2]]));
    server.answers.set("exec EXPLAIN t", table(["QUERY PLAN STRING"], [["PageFrame"]]));
    const handle = await open();
    const whole = await run(handle, "t");
    expect(whole.pageApplied).toBe(false);
    expect(await readAll(whole)).toEqual({ rows: [[1], [2]], end: undefined });
    expect(whole.results[0]?.rowCount).toBe(2);
    expect(server.requests.at(-1)?.params).not.toHaveProperty("limit");
    const none = await run(handle, "t", { page: { limit: 0, offset: 0 } });
    expect(server.requests.at(-1)?.params.limit).toBe("1,1");
    const later = await run(handle, "t", { page: { limit: 5, offset: 7 } });
    // The rows before this page were not read, so their number is not known.
    expect(later.results[0]?.rowCount).toBeUndefined();
    const counts = [];
    for (const limit of [2, 3]) {
      // oxlint-disable-next-line no-await-in-loop -- one page after the other.
      const [first] = (await run(handle, "t", { page: { limit, offset: 0 } })).results;
      counts.push(first?.rowCount);
    }
    // More rows may stand behind a page that is full.
    expect(counts).toEqual([undefined, 2]);
    expect([none.pageApplied, none.results[0]?.columns, (await readAll(none)).rows]).toEqual([
      true,
      [{ name: "x", type: "INT" }],
      [],
    ]);
    const plan = await run(handle, "t", { plan: true });
    expect((await readAll(plan)).rows).toEqual([["PageFrame"]]);
  });

  test("columns of one name or none are told apart", async () => {
    server.answers.set("exec t", table(["x INT", "x INT", " INT"], [[1, 2, 3]]));
    const answer = await run(await open(), "t");
    expect(answer.results[0]?.columns.map(({ name }) => name)).toEqual(["x", "x (2)", "(No column name)"]);
    expect((await readAll(answer)).rows).toEqual([[1, 2, 3]]);
  });

  test.each([
    ["the only row", ["MANY"]],
    ["a row behind others", ["FEW", "MANY"]],
    ["a row before others", ["MANY", "FEW"]],
  ])("%s shows an array of too many items as the text the server wrote, and says so once", async (_, kinds) => {
    // More than are read at once, too.
    const items = `[${"1.0,".repeat(2_100_000)}2.0]`;
    const array = '{"name":"a","type":"ARRAY","elemType":"DOUBLE","dim":1}';
    const head = `{"query":"q","columns":[{"name":"x","type":"INT"},${array},${array}],"timestamp":-1,"dataset":[`;
    const [first, ...others] = kinds.map((kind) => (kind === "MANY" ? `[1,${items},[1.0]]` : "[0,[1.0,2.0],null]"));
    server.answers.set("exec t", (_request, response) => {
      // A row has ended with the comma behind it, and the others come once it was read.
      response.write(`${head}${first}${others.length === 0 ? "" : ","}`);
      setTimeout(() => response.end(`${others.join(",")}],"count":${kinds.length}}`), 20);
      return undefined;
    });

    const handle = await open();
    const answer = await run(handle, "t");
    const { rows, end } = await readAll(answer);

    // The arrays of a row stay together: the short one beside the long one is the server's text too.
    expect(rows).toEqual(kinds.map((kind) => (kind === "MANY" ? [1, items, "[1.0]"] : [0, [1, 2], null])));
    expect(answer.warnings).toEqual([]);
    expect(end).toEqual({ rowCount: kinds.length, warnings: [staysTextWarning(["a", "a (2)"])] });
    // The server is asked for one row then too, for the columns.
    const none = await run(handle, "t", { page: { limit: 0, offset: 0 } });
    expect([none.warnings, await readAll(none)]).toEqual([[], { rows: [], end: undefined }]);
  });

  test("a statement without rows says that it ran", async () => {
    server.answers.set("exec insert", { body: { dml: "OK" } });
    server.answers.set("exec create", { body: { ddl: "OK" } });
    const handle = await open();
    const [dml, ddl] = [await run(handle, "insert"), await run(handle, "create")];
    expect(dml.warnings?.map(({ message }) => message)).toEqual([
      "The statement was carried out. QuestDB states no number of rows for it.",
      "In a table with WAL the change shows a moment later.",
    ]);
    expect(ddl.warnings).toHaveLength(1);
    expect(await readAll(ddl)).toMatchObject({ rows: [] });
  });

  test("the place of an error is in the text as typed", async () => {
    const text = "select '\u{1f600}', nope from t";
    const handle = await open();
    for (const [plan, front] of [
      [false, 0],
      [true, 8],
    ] as const) {
      const place = 31 + front + text.indexOf("nope");
      server.answers.set(`exec ${plan ? "EXPLAIN " : ""}${text}`, errorAnswer(400, "Invalid column: nope", place));
      // oxlint-disable-next-line no-await-in-loop -- one after the other.
      expect(await refusalOf(run(handle, text, plan ? { plan } : {}))).toEqual({
        kind: "query",
        message: "Invalid column: nope.",
        position: text.indexOf("nope") + 1,
      });
    }
    for (const place of [0, 30, 31 + text.length + 1, "x"]) {
      server.answers.set(`exec ${text}`, errorAnswer(400, "It failed", place));
      // oxlint-disable-next-line no-await-in-loop -- as above.
      expect(await refusalOf(run(handle, text))).toEqual({ kind: "query", message: "It failed." });
    }
  });

  test.each([
    ["", "The editor holds no statement. Nothing was sent."],
    [" \n", "The editor holds no statement. Nothing was sent."],
    ["\ud800", "The text holds half of a character, which cannot be sent as it is. Nothing was sent."],
    ["select 1; select 2", ONE_ONLY],
    ["/* it's */ select 1; select 2", ONE_ONLY],
    [`select '${"x".repeat(1_048_576)}'`, "The text is larger than 1 MiB, the most one run takes. Nothing was sent."],
  ])("is refused unsent for a text no statement can be", async (statement, message) => {
    for (const handle of [await open(), await guarded()]) {
      const before = server.requests.length;
      // oxlint-disable-next-line no-await-in-loop -- one connection after the other.
      expect(await refusalOf(run(handle, statement))).toMatchObject({ kind: "refused-before-send", message });
      expect(server.requests).toHaveLength(before);
    }
  });

  test("an error behind rows follows them, and closes the connection", async () => {
    server.answers.set(
      "exec t",
      streaming((response) => {
        setTimeout(() => response.end('[2]],"count":2,"error":"It failed", "errorPos":0}'), 40);
      }),
    );
    const answer = await run(await open(), "t");
    expect((await pull(answer)).rows).toEqual([[1]]);
    expect((await pull(answer)).rows).toEqual([[2]]);
    expect(await refusalOf(pull(answer))).toEqual({ kind: "query", message: "It failed." });
  });

  test("a result that is closed before its end lets the connection go, and its name", async () => {
    server.answers.set("exec t", streaming());
    const handle = await open();
    const answer = await run(handle, "t", { runId: "a" });
    await pull(answer);
    expect(await answer.results[0]?.close()).toEqual({});
    await pause(50);
    expect(await record.console.cancel?.(handle, { runId: "a" }, callContext())).toEqual({ cancelled: false });
    expect(server.requests.filter(({ sql }) => sql?.includes("query_activity"))).toEqual([]);
    await pull(await run(handle, "t", { runId: "a" }));
  });

  test("an answer that is refused at its first part lets the connection go", async () => {
    let closed = false;
    server.answers.set("exec t", (_, response) => {
      response.once("close", () => (closed = !response.writableEnded));
      response.write('{"columns":[],"dataset":[[1],');
      return undefined;
    });
    expect((await refusalOf(run(await open(), "t"))).message).toStartWith("The answer is not one of QuestDB.");
    await pause(50);
    expect(closed).toBe(true);
  });

  test("a second run of a name that is running is refused unsent", async () => {
    server.answers.set("exec t", streaming());
    const handle = await open();
    await run(handle, "t", { runId: "a" });
    expect(await refusalOf(run(handle, "u", { runId: "a" }))).toMatchObject({ kind: "refused-before-send" });
    expect(server.executed()).toEqual(["t"]);
  });
});

describe("a write whose answer is not known", () => {
  const DOUBT = "The statement may have been carried out. Look at the data before you run it again.";

  test.each([
    ["a failing server", { status: 500, body: "" }, "database"],
    ["another server's answer", { body: "<html>" }, "connection"],
    [
      "a cut connection",
      (_: unknown, response: ServerResponse) => {
        response.destroy();
        return undefined;
      },
      "connection",
    ],
  ] as const)("says so for %s, and is sent once", async (_name, answer, kind) => {
    server.answers.set("exec insert", answer as Handler);
    server.answers.set("validate insert", isRead);
    const refused = await refusalOf(run(await open(), "insert"));
    await pause(120);
    // Nothing stopped it, so nothing is looked for or ended behind it.
    expect(server.requests.at(-1)?.sql).toBe("insert");
    expect(refused.kind).toBe(kind);
    expect(refused.message).toEndWith(DOUBT);
    expect(server.executed()).toEqual(["insert"]);
    // What the server itself called a read cannot have changed anything.
    expect((await refusalOf(run(await guarded(), "insert"))).message).not.toContain(DOUBT);
  });

  test("is not said where only the question before it failed", async () => {
    const text = "/* it's */ insert";
    server.answers.set(`validate ${text}`, { status: 500, body: "" });
    expect(await refusalOf(run(await open(), text))).toEqual({
      kind: "database",
      message: "The server failed without a word.",
    });
    expect(server.executed()).toEqual([]);
  });

  test("is not said for an error the server states", async () => {
    server.answers.set("exec insert", errorAnswer(400, "It failed"));
    expect((await refusalOf(run(await open(), "insert"))).message).toBe("It failed.");
  });

  test("a session that is closed meanwhile says so", async () => {
    server.answers.set("exec insert", silent);
    const handle = await open();
    const refused = refusalOf(run(handle, "insert"));
    await pause(50);
    await record.close(handles.pop() as ServedHandle, callContext());
    expect(await refused).toEqual({
      kind: "connection",
      message: `The connection was closed while the request was out. ${DOUBT}`,
    });
  });
});

describe("the gate on every way a statement takes", () => {
  test("a plan is held to it as a run is", async () => {
    server.answers.set("validate EXPLAIN drop", isKind("DROP"));
    const refused = await refusalOf(run(await guarded(), "drop", { plan: true }));
    expect(refused).toMatchObject({ kind: "refused-before-send", outcome: "not-sent" });
    expect(server.executed()).toEqual([]);
  });

  test("a session opened under a read-only profile is held to it as a read-only connection is", async () => {
    server.answers.set("validate drop", isKind("DROP"));
    const refused = await refusalOf(run(await open({ policy: { readOnly: true, sendsStatements: false } }), "drop"));
    expect(refused).toMatchObject({ kind: "refused-before-send", outcome: "not-sent" });
    expect(server.executed()).toEqual([]);
  });

  test("a function this package does not know runs nothing on a read-only connection", async () => {
    server.answers.set(`exec ${FUNCTIONS}`, table(["name STRING"], [["renew"], ["avg"]]));
    const handle = await guarded();
    expect((await refusalOf(run(handle, "select RENEW()"))).message).toBe(
      "This text names renew, which this package does not know, and this connection is read-only. Nothing was run.",
    );
    expect(server.executed()).toEqual([]);
  });

  test.each([
    ["no list", errorAnswer(400, "unknown function name: functions()")],
    ["an empty one", table(["name STRING"])],
    [
      "one too long",
      table(
        ["name STRING"],
        Array.from({ length: 5_001 }, (_, at) => [`f${at}`]),
      ),
    ],
    ["one with something else in it", table(["name STRING"], [["avg"], [null]])],
  ])("nothing runs where the server answers %s of its functions, until it does", async (_name, answer) => {
    server.answers.set("validate select 1 x", isRead);
    server.answers.set("exec select 1 x", table(["x INT"], [[1]]));
    const known = server.answers.get(`exec ${FUNCTIONS}`) as Handler;
    server.answers.set(`exec ${FUNCTIONS}`, answer);
    const handle = await guarded();
    expect((await refusalOf(run(handle, "select 1 x"))).message).toStartWith(
      "The names of the server's functions could not be read, so nothing runs on this read-only connection.",
    );
    expect(server.executed()).toEqual([]);
    server.answers.set(`exec ${FUNCTIONS}`, known);
    expect((await readAll(await run(handle, "select 1 x"))).rows).toEqual([[1]]);
  });

  test("a text the server may read in another way runs on a writing connection only as a read", async () => {
    const text = "/* it's */ select 1";
    server.answers.set(`validate ${text}`, isKind("UPDATE"));
    const handle = await open();
    expect((await refusalOf(run(handle, text))).message).toContain("a statement of the kind UPDATE");
    expect(server.executed()).toEqual([]);
    server.answers.set(`validate ${text}`, isRead);
    server.answers.set(`exec ${text}`, table(["x INT"], [[1]]));
    expect((await readAll(await run(handle, text))).rows).toEqual([[1]]);
  });
});

/**
 * A server that carries a write on until it is told to end it, and that knows it `after` ms behind its arrival, as one
 * that is far away does. It answers the write itself once that is over.
 */
function carrying(after = 0) {
  let [arrived, write]: [number, ServerResponse | undefined] = [Number.POSITIVE_INFINITY, undefined];
  let mark = "";
  const state = { ended: 0, finished: false };
  const finish = (): void => {
    state.finished = true;
    write?.writeHead(200, { "content-type": "application/json" }).end('{"dml":"OK"}');
  };
  server.answers.set("exec insert", ({ sent }, response) => {
    [arrived, write, mark] = [performance.now(), response, markOf(sent).trim()];
    return undefined;
  });
  server.answers.set("exec", ({ sql = "" }) => {
    if (sql.startsWith("SELECT query_id")) {
      const runs = performance.now() - arrived >= after && sql.includes(mark) && state.ended === 0 && !state.finished;
      return table(["query_id LONG"], runs ? [["77"]] : []);
    }
    if (sql !== "CANCEL QUERY 77") return errorAnswer(400, `no answer for ${sql}`);
    state.ended += 1;
    write?.writeHead(400, { "content-type": "application/json" });
    write?.end(JSON.stringify({ query: "insert", error: "cancelled by user [fd=1]", position: 0 }));
    return { body: { ddl: "OK" } };
  });
  return { state, finish };
}

const ORDERS = ["cancel alone", "abort, then cancel", "cancel, then abort", "abort alone"] as const;

/** Stops a run in one of the orders Studio does; answers what the run and the cancel said. */
async function stopped(handle: ServedHandle, order: (typeof ORDERS)[number], statement: string) {
  const controller = new AbortController();
  const answer = run(handle, statement, { runId: "a" }, { signal: controller.signal });
  const refused = refusalOf(answer.then(readAll));
  await pause(40);
  if (order === "abort, then cancel") controller.abort();
  const told = order === "abort alone" ? undefined : record.console.cancel?.(handle, { runId: "a" }, callContext());
  if (order === "cancel, then abort" || order === "abort alone") controller.abort();
  return { refused: await refused, told: await told };
}

describe.each(ORDERS)("a stop: %s", (order) => {
  const CANCELLED = order === "abort alone" ? undefined : { cancelled: true };

  test("a write is ended on the server, though it is known there only later", async () => {
    const { state } = carrying(250);
    const { refused, told } = await stopped(await open(), order, "insert");
    expect(refused).toEqual({
      kind: "cancelled",
      message: "The server ended the statement. Rows an INSERT had stored by then stay.",
    });
    expect([told, state.ended]).toEqual([CANCELLED, 1]);
  });

  test("a read on a read-only connection is ended by closing it", async () => {
    server.answers.set("validate t", isRead);
    server.answers.set("exec t", silent);
    const { refused, told } = await stopped(await guarded(), order, "t");
    expect(refused).toEqual({ kind: "cancelled", message: "The statement was cancelled." });
    expect(told).toEqual(CANCELLED);
    expect(server.executed()).toEqual(["t"]);
  });

  test("rows that come are ended by closing them", async () => {
    server.answers.set("exec t", streaming());
    const { refused, told } = await stopped(await open(), order, "t");
    expect(refused).toEqual({ kind: "cancelled", message: "The statement was cancelled." });
    expect(told).toEqual(CANCELLED);
    expect(server.executed()).toEqual(["t"]);
  });

  test("a statement still at the gate is never sent", async () => {
    server.answers.set("validate t", silent);
    const { refused, told } = await stopped(await guarded(), order, "t");
    expect(refused).toEqual({
      kind: "cancelled",
      message: "The statement was cancelled before it was sent. Nothing was run.",
    });
    expect(told).toEqual(CANCELLED);
    expect(server.executed()).toEqual([]);
  });

  test("a statement that waits for a socket is never sent", async () => {
    server.answers.set("exec wait", silent);
    const handle = await open();
    const waiting = Array.from({ length: 6 }, () => refusalOf(run(handle, "wait")));
    await pause(40);
    const { refused, told } = await stopped(handle, order, "insert");
    expect(refused.message).toBe("The statement was cancelled before it was sent. Nothing was run.");
    expect(told).toEqual(CANCELLED);
    await pause(50);
    expect(server.executed()).toEqual(Array.from({ length: 6 }, () => "wait"));
    await record.close(handles.pop() as ServedHandle, callContext());
    await Promise.all(waiting);
  });
});

describe("a stop", () => {
  test("of a write that finished meanwhile says that it ended nothing", async () => {
    const { finish } = carrying(10_000);
    const handle = await open();
    const answer = run(handle, "insert", { runId: "a" });
    await pause(40);
    const told = record.console.cancel?.(handle, { runId: "a" }, callContext());
    await pause(150);
    finish();
    expect((await answer).warnings?.[0]?.message).toStartWith("The statement was carried out.");
    expect(await told).toEqual({ cancelled: false });
  });

  test("of a server that takes no cancel closes the connection", async () => {
    carrying();
    server.answers.set("exec CANCEL QUERY 77", errorAnswer(400, "Query cancellation is disabled"));
    const { refused } = await stopped(await open(), "cancel alone", "insert");
    expect(refused).toEqual({ kind: "cancelled", message: "The statement was cancelled." });
  });

  test("of a write whose connection breaks by itself asks no more, and tells the break", async () => {
    let write: ServerResponse | undefined;
    server.answers.set("exec insert", (_, response) => {
      write = response;
      return undefined;
    });
    const handle = await open();
    const refused = refusalOf(run(handle, "insert", { runId: "a" }));
    await pause(40);
    const told = record.console.cancel?.(handle, { runId: "a" }, callContext());
    await pause(150);
    write?.destroy();
    expect((await refused).message).toEndWith("Look at the data before you run it again.");
    expect(await told).toEqual({ cancelled: false });
    const { length } = server.requests;
    await pause(250);
    expect(server.requests).toHaveLength(length);
  });

  test("of a statement whose host is still looked up is told as one that was never sent", async () => {
    let looks = true;
    const egress = loopbackEgress();
    const handle = await open({
      connection: { host: "localhost" },
      egress: {
        lookup(host) {
          const lookup = egress.lookup(host);
          return ((...asked: Parameters<typeof lookup>) => {
            if (looks) lookup(...asked);
          }) as typeof lookup;
        },
      },
      policy: { refuseWrites: true },
    });
    server.answers.set("validate t", () => {
      looks = false;
      return { ...isRead, headers: { connection: "close" } };
    });
    const { refused, told } = await stopped(handle, "cancel alone", "t");
    expect(refused).toEqual({
      kind: "cancelled",
      message: "The statement was cancelled before it was sent. Nothing was run.",
    });
    expect(told).toEqual({ cancelled: true });
    expect(server.executed()).toEqual([]);
  });

  test("of a run nobody knows ends nothing", async () => {
    expect(await record.console.cancel?.(await open(), { runId: "a" }, callContext())).toEqual({ cancelled: false });
  });

  test("somebody else's cancel is told as one", async () => {
    server.answers.set("exec t", errorAnswer(400, "cancelled by user [fd=1]"));
    expect(await refusalOf(run(await open(), "t"))).toEqual({
      kind: "cancelled",
      message: "Somebody cancelled the statement on the server.",
    });
  });
});

describe("the time of a statement", () => {
  test("ends a write on the server inside the call", async () => {
    const { state } = carrying();
    const started = performance.now();
    const refused = await refusalOf(run(await open(), "insert", {}, { deadlineMs: 800 }));
    expect(refused).toEqual({
      kind: "timeout",
      message:
        "The statement took longer than its time, and the server ended it. Rows an INSERT had stored by then stay.",
    });
    expect(state.ended).toBe(1);
    expect(performance.now() - started).toBeLessThan(800);
  });

  test("is the connection's own where that is shorter, and is told to the server", async () => {
    server.answers.set("exec t", streaming());
    const answer = await run(await open({ statementTimeoutMs: 300 }), "t");
    await pull(answer);
    expect(await refusalOf(pull(answer))).toEqual({
      kind: "timeout",
      message: "The statement took longer than its time, so it was ended.",
    });
    expect(Number(server.requests.at(-1)?.headers["statement-timeout"])).toBeLessThanOrEqual(300);
  });

  test("ends a statement at the gate unsent", async () => {
    server.answers.set("validate t", silent);
    const refused = await refusalOf(run(await guarded({ statementTimeoutMs: 100 }), "t"));
    expect(refused).toEqual({
      kind: "timeout",
      message: "The statement's time ended before it was sent. Nothing was run.",
    });
    expect(server.executed()).toEqual([]);
  });
});
