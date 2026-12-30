/**
 * The record as Studio's host calls it, over a server on this machine that answers as Proton does: the open, one run
 * from its text to its last row, the page, the plan, the gate, the read of new rows, and every way a run is stopped.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { REFUSED_LOOPBACK_PORT } from "@libredb/provider-sdk/testing";
import { capturedAnswers, VERSIONS } from "../helpers/captures";
import { BASIC, PASSWORD, USER } from "../helpers/credentials";
import { passThroughEgress } from "../helpers/egress";
import {
  after,
  COUNTED,
  counted,
  done,
  endless,
  errorAnswer,
  exceptionText,
  type FakeServer,
  fakeServer,
  finish,
  type Handler,
  OPENING,
  opening,
  rowsText,
  silent,
  start,
  table,
} from "../helpers/fake-server";
import {
  callContext,
  type CallOptions,
  openContext,
  type Opening,
  pull,
  readAll,
  refusalOf,
  served,
} from "../helpers/served";

const record = served();
const servers: FakeServer[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

async function serving(answers: Readonly<Record<string, Handler>> = {}): Promise<FakeServer> {
  const server = await fakeServer(answers);
  servers.push(server);
  return server;
}

/** A server with `answers` and an open connection to it, and how to run a text on it. */
async function connected(answers: Readonly<Record<string, Handler>> = {}, opening: Opening = {}) {
  const server = await serving(answers);
  const { handle } = await record.open(openContext(server.port, opening));
  const run = (statement: string, more: object = {}, call: CallOptions = {}) =>
    record.console.execute(handle, { statement, page: { limit: 100, offset: 0 }, ...more } as never, callContext(call));
  const cancel = (runId: string, deadlineMs = 5_000) =>
    record.console.cancel!(handle, { runId }, callContext({ deadlineMs }));
  return { server, handle, run, cancel, close: () => record.close(handle, callContext()) };
}

const said = ({ warnings }: { readonly warnings: readonly { readonly message: string }[] }) =>
  warnings.map(({ message }) => message);
/** Waits until `holds`, for at most two seconds. */
async function until(holds: () => boolean): Promise<void> {
  for (let each = 0; each < 400 && !holds(); each += 1) {
    // oxlint-disable-next-line no-await-in-loop -- looked at again only a moment later.
    await Bun.sleep(5);
  }
  expect(holds()).toBe(true);
}

const READ = "SELECT a FROM t";
const ROWS = table(["a int64"], [["1"], ["2"]]);
const LIVE = "SELECT a FROM t SETTINGS query_mode='streaming'";
const plan = (...lines: string[]) =>
  table(
    ["explain string"],
    lines.map((line) => [line]),
  );
const WAITING = plan("(Expression)", "  StreamingStoreSource 0 → 1");
const STORED = plan("(Expression)", "  MergeTreeSelect 0 → 1");

describe("the open", () => {
  test("asks one question that any user may ask, and signs in with it", async () => {
    const { server } = await connected();
    expect(server.requests).toHaveLength(1);
    const [{ method, path, sql, params, headers }] = server.requests as [FakeServer["requests"][number]];
    expect([method, path, sql]).toEqual(["POST", "/", OPENING]);
    expect(Object.keys(params).sort()).toEqual(["default_format", "query_id"]);
    expect(headers.authorization).toBe(`Basic ${BASIC}`);
    expect(headers["user-agent"]).toBe("LibreDB-Studio");
  });

  test("dials through the call's egress service, and not at all without one", async () => {
    const server = await serving();
    const egress = passThroughEgress();
    await record.open(openContext(server.port, { egress, connection: { host: "localhost" } }));
    expect(egress.asked).toContain("localhost");
    const before = server.sockets.dialled;
    await expect(record.open(openContext(server.port, { egress: null }))).rejects.toThrow();
    expect(server.sockets.dialled).toBe(before);
  });

  test.each([
    [
      errorAnswer(403, 516, `${USER}: Authentication failed`),
      "authentication",
      "The server refused the user name or the password.",
    ],
    [errorAnswer(404, 81, "Database nowhere doesn't exist"), "config", "There is no database nowhere."],
    [{ status: 302, headers: { location: "http://127.0.0.1:1/" } }, "connection", "redirect"],
    [{ text: "<html>" }, "connection", "The answer is not one of Timeplus Proton."],
    [{ status: 502, format: null, text: "Bad Gateway" }, "database", "The server failed without a word."],
    [opening("3.0.33", 1, "streaming"), "config", "Use port 8123."],
  ] as const)("is refused by %j", async (answer, kind, sentence) => {
    const server = await serving({ [OPENING]: answer as Handler });
    const refused = await refusalOf(record.open(openContext(server.port, { connection: { database: "nowhere" } })));
    expect(refused.kind).toBe(kind);
    expect(refused.message).toContain(sentence);
    await until(() => server.sockets.open === 0);
  });

  test("an answer without Proton's header is another server's", async () => {
    const server = await serving({
      [OPENING]: (_request, response) => {
        response.writeHead(200);
        response.end(opening().text);
        return undefined;
      },
    });
    expect((await refusalOf(record.open(openContext(server.port)))).message).toContain("is not one of Timeplus Proton");
  });

  test("a port that nobody listens on is named with what to check", async () => {
    const refused = await refusalOf(record.open(openContext(REFUSED_LOOPBACK_PORT)));
    expect(refused).toMatchObject({ kind: "connection", message: expect.stringContaining("Check Host, Port") });
  });
});

test("Test Connection asks the server about its build, and Health about its time", async () => {
  const { handle, server } = await connected({ "SELECT uptime() AS seconds": table(["seconds uint32"], [[61]]) });
  expect(await record.testConnection!.check!(handle, callContext())).toEqual({ cautions: [] });
  expect(server.requests.at(-1)).toMatchObject({ method: "GET", path: "/proton/info" });
  expect(await record.health(handle, callContext())).toMatchObject({ uptime: "1.02m" });
  server.answers.set("/proton/info", { status: 404, text: "" });
  expect(await record.testConnection!.check!(handle, callContext())).toEqual({ cautions: [] });
});

describe("one run", () => {
  test("sends the text as it was typed, with the settings and no page beside it", async () => {
    const text = `  ${READ} -- ü\n;`;
    const { server, run } = await connected({ [text]: ROWS });
    // Half a second above the full one, so that the time the call itself takes does not decide the number.
    const answer = await run(text, { page: { limit: 2, offset: 0 } }, { deadlineMs: 20_500 });
    expect(answer).toMatchObject({ pageApplied: true, warnings: [] });
    expect(answer.results[0]?.columns).toEqual([{ name: "a", type: "int64" }]);
    expect(await readAll(answer)).toMatchObject({ rows: [[1], [2]] });
    const { sql, params } = server.requests[1]!;
    expect(sql).toBe(text);
    const { query_id: id, max_execution_time: seconds, ...rest } = params;
    expect(id).toMatch(/^[0-9a-f-]{36}$/);
    expect(seconds).toBe("17");
    expect(rest).toEqual({
      default_format: "JSONCompact",
      query_mode: "snapshot",
      max_query_size: "1100000",
      output_format_json_quote_64bit_integers: "0",
      output_format_json_quote_decimals: "1",
      output_format_json_quote_denormals: "1",
      output_format_decimal_trailing_zeros: "1",
      output_format_json_escape_forward_slashes: "0",
    });
  });

  test("counts the rows only where these are all of them", async () => {
    const { run } = await connected({ "SELECT*": ROWS, [LIVE]: ROWS });
    const counted = async (more: object) => {
      const answer = await run(READ, more);
      return (await readAll(answer)).end?.rowCount ?? answer.results[0]?.rowCount;
    };
    expect(await counted({ page: { limit: 100, offset: 0 } })).toBe(2);
    expect(await counted({ page: { unlimited: true } })).toBe(2);
    expect(await counted({ page: { limit: 2, offset: 0 } })).toBeUndefined();
    expect(await counted({ page: { limit: 100, offset: 2 } })).toBeUndefined();
  });

  test("cuts a page from the rows as they come, and ends the statement behind it", async () => {
    const rows = Array.from({ length: 30 }, (_, at) => [String(at)]);
    const { server, run } = await connected({ [READ]: endless(["a int64"], { rows }) });
    for (const [offset, expected] of [
      [0, [[0], [1], [2]]],
      [26, [[26], [27], [28]]],
    ] as const) {
      // oxlint-disable-next-line no-await-in-loop -- one page after the other.
      const answer = await run(READ, { page: { limit: 3, offset } });
      // oxlint-disable-next-line no-await-in-loop -- as above.
      expect((await readAll(answer)).rows).toEqual(expected as never);
    }
    await until(() => server.running.size === 0);
    expect(server.requests.every(({ params }) => !("limit" in params) && !("offset" in params))).toBe(true);
  });

  test("a page of no rows far behind reads the columns and no more", async () => {
    const { server, run } = await connected({ [READ]: endless(["a int64"], { rows: [["1"], ["2"]] }) });
    const answer = await run(READ, { page: { limit: 0, offset: 5_000_000 } });
    // A read that went on would be asked about.
    expect(server.requests.filter(({ sql }) => /EXPLAIN|system\.processes/.test(sql))).toEqual([]);
    expect(answer.results[0]?.columns).toHaveLength(1);
    expect((await readAll(answer)).rows).toEqual([]);
    await until(() => server.running.size === 0);
  });

  test("a page whose statement the server does not confirm to have ended is whole, and says so", async () => {
    const rows = Array.from({ length: 30 }, (_, at) => [String(at)]);
    const { run } = await connected({
      [READ]: endless(["a int64"], { rows }),
      "KILL*": errorAnswer(500, 497, "Not enough privileges"),
    });
    const { rows: shown, end } = await readAll(await run(READ, { page: { limit: 3, offset: 2 } }));
    expect(shown).toEqual([[2], [3], [4]]);
    expect(end?.warnings?.map(({ message }) => message)).toEqual([
      "The page is whole. The server did not confirm the end of the statement behind it, so it may still run there: look for it under Sessions.",
    ]);
  });

  test("a page of no rows has the columns and no row", async () => {
    const { server, run } = await connected({ [READ]: ROWS });
    const answer = await run(READ, { page: { limit: 0, offset: 0 } });
    expect(answer.results[0]?.columns).toHaveLength(1);
    expect((await readAll(answer)).rows).toEqual([]);
  });

  test.each(["SHOW STREAMS", "DESCRIBE t"])("%s has no page of Studio's, and says so", async (text) => {
    const { server, run } = await connected({ [text]: ROWS });
    expect((await run(text)).pageApplied).toBe(false);
    expect(server.requests.at(-1)?.params).not.toHaveProperty("limit");
  });

  test("the plan is asked for, and never the statement", async () => {
    const insert = "INSERT INTO t SELECT a FROM t";
    const { server, run } = await connected({ [`EXPLAIN ${insert}`]: STORED });
    const answer = await run(insert, { plan: true });
    expect((await readAll(answer)).rows).toHaveLength(2);
    expect(answer.pageApplied).toBe(false);
    expect(server.executed()).toEqual([`EXPLAIN ${insert}`]);
  });

  test("an INSERT and a definition answer a sentence and no rows", async () => {
    const { run } = await connected({ "INSERT*": done, "CREATE*": done, "KILL*": table(["a string"], [["x"]]) });
    const insert = await run("INSERT INTO t (a) VALUES (1)");
    expect(said(insert)).toEqual([
      "The rows were taken. Proton states no number, and they show in a read about two seconds later.",
    ]);
    expect(await readAll(insert)).toMatchObject({ rows: [] });
    expect(said(await run("CREATE STREAM t (a int8)"))).toEqual(["The statement was carried out."]);
    expect((await readAll(await run("KILL QUERY WHERE 1"))).rows).toEqual([["x"]]);
  });

  test("a read that is answered without a word is a failure", async () => {
    const { run } = await connected({ [READ]: done });
    expect(await refusalOf(run(READ))).toMatchObject({
      kind: "connection",
      message: "The server answered this read without a word.",
    });
  });

  test("EMIT on stored rows, and a row of totals, are said beside the rows", async () => {
    const emit = "SELECT count() AS a FROM t EMIT PERIODIC 1s";
    const totals = `${start(["a int64"])}${rowsText([["1"]])}\n\t],\n\n\t"totals": ["7"],\n\n\t"rows": 1}`;
    const { run } = await connected({ [emit]: ROWS, "SELECT totals": { text: totals } });
    expect(said(await run(emit))[0]).toStartWith("EMIT works only on a read of new rows.");
    const secret = await connected({ "SELECT totals": { text: totals.replace('"7"', JSON.stringify(PASSWORD)) } });
    expect(said(await secret.run("SELECT totals")).join()).not.toContain(PASSWORD);
    expect(said(await run("SELECT totals"))).toEqual(['The totals row is not among the rows: ["7"]']);
  });

  test("a map with a key twice is its text, and the result says so once", async () => {
    const twice = `${start(["m map(string, int8)", "n map(string, int8)"])}[{"a":1,"a":2},{"b":1}]`;
    const late = `${",[{},{}]".repeat(12_000)},[{},{"b":1,"b":2}]`;
    const { run } = await connected({
      [READ]: { text: `${twice}${finish(1)}` },
      "SELECT late": { text: `${twice}${late}${finish(12_002)}` },
    });
    const whole = await run(READ);
    expect(said(whole)).toEqual(["A map that holds a key twice is shown as the server wrote it, here in m."]);
    expect((await readAll(whole)).rows).toEqual([['{"a":1,"a":2}', { b: 1 }]]);
    const parts = await run("SELECT late", { page: { unlimited: true } });
    const { rows, end } = await readAll(parts);
    expect(rows.at(-1)).toEqual([{}, '{"b":1,"b":2}']);
    const all = [...said(parts), ...(end?.warnings ?? []).map(({ message }) => message)];
    expect(all.at(-1)).toBe("A map that holds a key twice is shown as the server wrote it, here in m, n.");
  });

  test.each([
    ["", "The text holds no statement."],
    [" \n", "The text holds no statement."],
    ["-- nothing", "The text holds no statement."],
    ["SELECT 1; SELECT 2", "Timeplus Proton takes one statement in a request. Run them one by one."],
    ["SELECT '\ud800'", "The text holds half of a character, which cannot be sent as it is."],
    [`SELECT '${"x".repeat(1_048_576)}'`, "The text is larger than 1 MiB, the most one run takes."],
    [
      "INSERT INTO t SELECT a FROM u SETTINGS query_mode='streaming'",
      "This INSERT reads rows as they come, so it never ends",
    ],
    ["SUBSCRIBE TO SELECT a FROM u SETTINGS query_mode='streaming'", "SUBSCRIBE never ends"],
  ])("%j is refused before it is sent", async (text, sentence) => {
    const { server, run } = await connected();
    const refused = await refusalOf(run(text));
    expect(refused).toMatchObject({ kind: "refused-before-send", outcome: "not-sent" });
    expect(refused.message).toStartWith(sentence);
    expect(refused.message).toEndWith("Nothing was sent.");
    expect(server.executed()).toEqual([]);
  });

  test("a mistake has its place in the text, counted in letters and not in bytes", async () => {
    const text = "SELECT 'üü', FROM";
    const { run } = await connected({ "*": errorAnswer(400, 62, "Syntax error: failed at position 16 ('FROM')") });
    expect(await refusalOf(run(text))).toMatchObject({ kind: "query", position: 14 });
    expect(await refusalOf(run(text, { plan: true }))).toMatchObject({ kind: "query", position: 8 });
    const { run: far } = await connected({ "*": errorAnswer(400, 62, "Syntax error: failed at position 999 ('x')") });
    expect((await refusalOf(far(text))).position).toBeUndefined();
  });

  test("a failure that comes with the head of a list and with a status of its own is told", async () => {
    const text = `${start(["a int64"])}${finish(0, `\t"exception": ${JSON.stringify(exceptionText(241, "Memory limit exceeded"))},\n\n`)}`;
    const { run } = await connected({ [READ]: { status: 500, text } });
    expect(await refusalOf(run(READ))).toMatchObject({ kind: "query", message: "Memory limit exceeded." });
  });

  test("a failure behind the first rows is the end of the result", async () => {
    const rows = Array.from({ length: 12_000 }, (_, at) => [String(at)]);
    const failed = finish(0, `\t"exception": ${JSON.stringify(exceptionText(241, "Memory limit exceeded"))},\n\n`);
    const { run } = await connected({ [READ]: { text: `${start(["a int64"])}${rowsText(rows)}${failed}` } });
    const answer = await run(READ, { page: { unlimited: true } });
    expect(await refusalOf(readAll(answer))).toMatchObject({ kind: "query", message: "Memory limit exceeded." });
  });

  test("an answer that breaks off is never a whole one, and a statement that writes may have run", async () => {
    const broken: Handler = (_request, response) => {
      response.destroy();
      return undefined;
    };
    const { run } = await connected({
      [READ]: { text: `${start(["a int64"])}${rowsText([["1"]])}` },
      "INSERT*": broken,
    });
    expect((await refusalOf(run(READ))).message).toContain("broke off before its end");
    expect((await refusalOf(run("INSERT INTO t (a) VALUES (1)"))).message).toEndWith(
      "The statement may have been carried out. Look at the data before you run it again.",
    );
  });

  test("no request of a call goes on past the connection's own time", async () => {
    const { server, run } = await connected({ "*": ROWS }, { statementTimeoutMs: 4_500 });
    await run(READ);
    expect(server.requests.at(-1)?.params.max_execution_time).toBe("4");
  });
});

test("a read of new rows whose page fills later is ended on the server", async () => {
  const { server, run } = await connected({
    [LIVE]: endless(["a int64"], { rows: [["1"]], everyMs: 150, more: [["2"]] }),
    [COUNTED]: counted(1),
  });
  const answer = await run(LIVE, { page: { limit: 4, offset: 0 } });
  expect((await readAll(answer)).rows).toEqual([[1], [2], [2], [2]]);
  expect(said(answer)).toEqual(["This read waits for new rows and never ends. It stopped at 4 rows."]);
  expect([server.killed().length, server.running.size]).toEqual([1, 0]);
});

describe("a read-only connection of a user who may write", () => {
  const gated = (answers: Readonly<Record<string, Handler>>) =>
    connected(answers, { policy: { refuseWrites: true } } as Opening);
  const TUMBLE = "SELECT a FROM tumble(t, 1s) SETTINGS query_mode='streaming'";

  test("reads a stream through a function it knows, and is let change nothing in any other read", async () => {
    const { server, run } = await gated({ "SELECT*": ROWS });
    for (const [text, level] of [
      ["SELECT a FROM t", "1"],
      ["SELECT a FROM table(t)", "2"],
      ["SELECT a FROM a_view(b = 1)", "1"],
      ["SELECT a FROM table(t), a_view(b = 1)", "1"],
    ] as const) {
      // oxlint-disable-next-line no-await-in-loop -- one after the other.
      await readAll(await run(text));
      expect([text, server.requests.at(-1)?.params.readonly]).toEqual([text, level]);
    }
  });

  test("ends such a read that waits for new rows as on any other connection", async () => {
    const { server, run } = await gated({
      [TUMBLE]: endless(["a int64"], { rows: [["1"]] }),
      [COUNTED]: counted(1),
    });
    const answer = await run(TUMBLE, {}, { deadlineMs: 6_000 });
    expect(said(answer).join()).toContain("This read waits for new rows and never ends.");
    const asked = server.requests.filter(({ sql }) => sql.includes("system.processes"));
    expect(asked.map(({ params }) => params.readonly)).toEqual(["2"]);
  });
});

describe("a user that may change no setting", () => {
  const bare = (answers: Readonly<Record<string, Handler>> = {}) =>
    connected({ [OPENING]: opening("3.0.33", 1, "table"), ...answers });

  test("sends none, and has every page", async () => {
    const big = table(
      ["a int64", "d decimal(9, 2)"],
      [
        [1, 1.5],
        [2, 2],
        [3, 3],
      ],
    );
    const { server, run } = await bare({ [READ]: big });
    const answer = await run(READ, { page: { limit: 2, offset: 0 } });
    expect((await readAll(answer)).rows).toEqual([
      [1, 1.5],
      [2, 2],
    ]);
    expect(Object.keys(server.requests[1]!.params).sort()).toEqual(["default_format", "query_id"]);
    expect((await readAll(await run(READ, { page: { limit: 2, offset: 2 } }))).rows).toEqual([[3, 3]]);
  });

  test("never asks about a read, since none of its reads may wait", async () => {
    const { server, run } = await bare({ [READ]: after(600, ROWS) });
    expect((await readAll(await run(READ))).rows).toEqual([[1], [2]]);
    expect(server.executed()).toEqual([READ]);
  });
});

describe("a read-only connection", () => {
  const guarded = (answers: Readonly<Record<string, Handler>> = {}) =>
    connected({ "*": ROWS, ...answers }, { policy: { refuseWrites: true } });

  test("asks the server for a read-only run with every request", async () => {
    const { server, handle, run } = await guarded();
    await run(READ);
    await record.objects!.tree!(handle, { action: "containers" }, callContext());
    expect(server.requests.slice(1).map(({ params }) => params.readonly)).toEqual(["1", "1"]);
  });

  test("runs no write, and no table function that reaches outside, and sends neither", async () => {
    const { server, run } = await guarded();
    for (const text of ["INSERT INTO t (a) VALUES (1)", "DROP STREAM t", "SELECT * FROM `File` ('x')"]) {
      for (const more of [{}, { plan: true }]) {
        // oxlint-disable-next-line no-await-in-loop -- one text after the other.
        expect(await refusalOf(run(text, more))).toMatchObject({
          kind: "refused-before-send",
          outcome: "not-sent",
        });
      }
    }
    expect(server.executed()).toEqual([]);
  });

  test("of a user whose own level is 2 sends no level, and the gate is the same", async () => {
    const { server, run } = await guarded({ [OPENING]: opening("3.0.33", 2) });
    await run(READ);
    expect(server.requests.at(-1)?.params).not.toHaveProperty("readonly");
    expect(server.requests.at(-1)?.params).toHaveProperty("query_mode");
    expect((await refusalOf(run("SELECT * FROM url('x')"))).kind).toBe("refused-before-send");
  });

  test("a connection that may write says nothing of a level", async () => {
    const { server, run } = await connected({ "*": ROWS });
    await run(READ);
    expect(server.requests.at(-1)?.params).not.toHaveProperty("readonly");
  });
});

describe("a read that waits for new rows", () => {
  /** With four seconds a read of new rows has two of them, and is asked about after a quarter of one. */
  const SHORT = { deadlineMs: 4_000 };

  test("ends after its time with the rows that came, and the server ends it", async () => {
    const { server, run } = await connected({
      [LIVE]: endless(["a int64"], { rows: [["1"]], everyMs: 300, more: [["2"]] }),
      [`EXPLAIN PIPELINE ${LIVE}`]: WAITING,
    });
    const began = performance.now();
    const answer = await run(LIVE, {}, SHORT);
    expect(performance.now() - began).toBeWithin(1_900, 2_800);
    const { rows, end } = await readAll(answer);
    expect(rows.length).toBeWithin(4, 9);
    expect(end?.rowCount).toBeUndefined();
    expect(said(answer)).toEqual([
      `This read waits for new rows and never ends. These are the ${rows.length} rows of the first 2 seconds. The server has stopped it. Run it again for later ones.`,
    ]);
    expect(server.killed()).toEqual([server.requests[1]!.params.query_id!]);
    expect(server.running.size).toBe(0);
  });

  test("shows the only row that came, behind which no other announced itself, and no half of one", async () => {
    const half: Handler = (request, response) => {
      (endless(["a int64"], { rows: [["1"]] }) as (...of: unknown[]) => unknown)(request, response);
      response.write(',\n\t\t["2');
      return undefined;
    };
    for (const read of [endless(["a int64"], { rows: [["1"]] }), half]) {
      // oxlint-disable-next-line no-await-in-loop -- one read after the other.
      const { run } = await connected({ [LIVE]: read, [`EXPLAIN PIPELINE ${LIVE}`]: WAITING });
      // oxlint-disable-next-line no-await-in-loop -- as above.
      const answer = await run(LIVE, {}, SHORT);
      expect(said(answer)[0]).toContain("This is the 1 row of the first 2 seconds.");
      // oxlint-disable-next-line no-await-in-loop -- as above.
      expect((await readAll(answer)).rows).toEqual([[1]]);
    }
  });

  test("has ten seconds where the call has the time, and none came", async () => {
    const { run, server } = await connected({ [READ]: endless(["a int64"]), [`EXPLAIN PIPELINE ${READ}`]: WAITING });
    const began = performance.now();
    const answer = await run(READ, {}, { deadlineMs: 60_000 });
    expect(performance.now() - began).toBeWithin(9_900, 11_000);
    expect((await readAll(answer)).rows).toEqual([]);
    expect(answer.results[0]?.columns).toEqual([{ name: "a", type: "int64" }]);
    expect(said(answer)).toEqual([
      "This read waits for new rows, and none came in 10 seconds. The server has stopped it. For what is stored, leave out query_mode, or read the stream and not this view.",
    ]);
    expect(server.running.size).toBe(0);
  }, 20_000);

  test("without a head before its time is still the answer it is", async () => {
    const { run, server } = await connected({ [READ]: silent, [`EXPLAIN PIPELINE ${READ}`]: WAITING });
    const answer = await run(READ, {}, SHORT).catch((error: Error) => error.message);
    expect(typeof answer === "string" ? answer : said(answer)[0]).toContain("waits for new rows");
    expect(server.running.size).toBe(0);
  });

  test("that ended with a full page says so", async () => {
    const { run, server } = await connected({ [LIVE]: ROWS });
    const answer = await run(LIVE, { page: { limit: 2, offset: 0 } });
    expect(said(answer)).toEqual(["This read waits for new rows and never ends. It stopped at 2 rows."]);
    expect(server.killed()).toEqual([]);
    expect(said(await run(LIVE))).toEqual([]);
  });

  test("whose rows come faster than they may be held stops at these", async () => {
    const rows = Array.from({ length: 10_500 }, (_, at) => [String(at)]);
    const { run } = await connected({
      [LIVE]: endless(["a int64"], { rows: [["0"]], everyMs: 400, more: rows }),
      [`EXPLAIN PIPELINE ${LIVE}`]: WAITING,
    });
    const answer = await run(LIVE, { page: { unlimited: true } }, SHORT);
    const { length } = (await readAll(answer)).rows;
    expect(length).toBeGreaterThanOrEqual(10_000);
    expect(said(answer)[0]).toBe(
      `This read waits for new rows and never ends. It stopped at ${length.toLocaleString("en-US")} rows.`,
    );
  });

  test("is known by what the server counts of it, where its plan does not show it", async () => {
    const { run, server } = await connected({
      [LIVE]: endless(["a int64"]),
      [`EXPLAIN PIPELINE ${LIVE}`]: STORED,
      [COUNTED]: counted(1),
    });
    expect(said(await run(LIVE, {}, SHORT))[0]).toContain("This read waits for new rows, and none came in 2 seconds.");
    const asked = server.requests.find(({ sql }) => sql.startsWith("SELECT ProfileEvents"));
    expect(asked?.sql).toEndWith(`WHERE query_id = '${server.requests[1]!.params.query_id}'`);
  });

  test("is found behind views, one level at a time, where its source reads both what is there and what comes", async () => {
    const outside = plan("  LogStream 0 → 1");
    const { run, server } = await connected({
      [READ]: endless(["a int64"]),
      [`EXPLAIN PIPELINE ${READ}`]: outside,
      [`EXPLAIN SYNTAX ${READ}`]: plan("SELECT a FROM (SELECT a FROM v) AS t"),
      "EXPLAIN SYNTAX SELECT a FROM (SELECT a FROM v) AS t": plan(
        "SELECT a",
        "FROM (SELECT a FROM l",
        "SETTINGS query_mode = 'streaming')",
      ),
    });
    expect(said(await run(READ, {}, SHORT))[0]).toContain("This read waits for new rows, and none came in 2 seconds.");
    expect(
      server
        .executed()
        .slice(1, 4)
        .map((sql) => sql.slice(0, 16)),
    ).toEqual(["EXPLAIN PIPELINE", "EXPLAIN SYNTAX S", "EXPLAIN SYNTAX S"]);
  });

  test("is one as well where the question itself waited, and where nobody answers but the text says it", async () => {
    const waited = errorAnswer(
      408,
      159,
      "Timeout exceeded: elapsed 1 seconds, maximum: 1: While executing StreamingStoreSource",
    );
    const { run } = await connected({ [READ]: endless(["a int64"]), [`EXPLAIN PIPELINE ${READ}`]: waited });
    expect(said(await run(READ, {}, SHORT))[0]).toContain("waits for new rows");
    const failing = await connected({
      [LIVE]: endless(["a int64"]),
      [`EXPLAIN PIPELINE ${LIVE}`]: { status: 502, format: null },
    });
    expect(said(await failing.run(LIVE, {}, SHORT))[0]).toContain("waits for new rows");
  });

  test("keeps its rows where it fails behind them, and says why", async () => {
    const { run } = await connected({
      [LIVE]: (request, response) => {
        (endless(["a int64"], { rows: [["1"]] }) as (...of: unknown[]) => unknown)(request, response);
        const failed = `\t"exception": ${JSON.stringify(exceptionText(241, "Memory limit exceeded"))},\n\n`;
        setTimeout(() => response.end(finish(1, failed)), 700);
        return undefined;
      },
      [`EXPLAIN PIPELINE ${LIVE}`]: WAITING,
    });
    const answer = await run(LIVE, {}, SHORT);
    expect((await readAll(answer)).rows).toEqual([[1]]);
    expect(said(answer)).toEqual(["Memory limit exceeded."]);
  });

  test("whose stop the server does not confirm says that", async () => {
    const { run } = await connected({
      [LIVE]: endless(["a int64"], { rows: [["1"]] }),
      [`EXPLAIN PIPELINE ${LIVE}`]: WAITING,
      "KILL*": errorAnswer(500, 497, "Not enough privileges"),
    });
    const answer = await run(LIVE, {}, SHORT);
    expect((await readAll(answer)).rows).toEqual([[1]]);
    expect(said(answer)[0]).toContain("The server did not confirm the stop, so it may still run there.");
  });
});

describe("a read that is only slow", () => {
  test("is never cut, and is asked about once", async () => {
    const { run, server } = await connected({ [READ]: after(3_000, ROWS), [`EXPLAIN PIPELINE ${READ}`]: STORED });
    const answer = await run(READ, {}, { deadlineMs: 5_000 });
    expect((await readAll(answer)).rows).toEqual([[1], [2]]);
    expect(said(answer)).toEqual([]);
    expect(server.executed()).toEqual([READ, `EXPLAIN PIPELINE ${READ}`]);
    expect(server.killed()).toEqual([]);
  });

  test("hands on the rows it gathered before the question, each once", async () => {
    const { run } = await connected({
      [READ]: (request, response) => {
        (endless(["a int64"], { rows: [["1"]] }) as (...of: unknown[]) => unknown)(request, response);
        setTimeout(() => response.write(`,${rowsText([["2"]])}`), 500);
        setTimeout(() => response.end(`,${rowsText([["3"]])}${finish(3)}`), 900);
        return undefined;
      },
      [`EXPLAIN PIPELINE ${READ}`]: STORED,
    });
    expect((await readAll(await run(READ))).rows).toEqual([[1], [2], [3]]);
  });

  test("that ends quickly asks nothing", async () => {
    const { run, server } = await connected({ [READ]: after(100, ROWS) });
    await readAll(await run(READ));
    expect(server.executed()).toEqual([READ]);
  });

  test.each([
    ["is refused", errorAnswer(400, 48, "Not implemented")],
    ["has no answer", { status: 502, format: null, text: "" }],
    ["finds a source that may wait in a text that does not", plan("  Random 0 → 1")],
  ] as const)("goes on where the question %s", async (_how, asked) => {
    const { run } = await connected({
      [READ]: after(900, ROWS),
      [`EXPLAIN PIPELINE ${READ}`]: asked as Handler,
      "EXPLAIN SYNTAX*": plan(READ),
    });
    const answer = await run(READ);
    expect([(await readAll(answer)).rows, said(answer)]).toEqual([[[1], [2]], []]);
  });
});

describe("a stop", () => {
  const CANCELLED = "The statement was cancelled.";
  const slow = (answers: Readonly<Record<string, Handler>> = {}) =>
    connected({ [READ]: endless(["a int64"]), [`EXPLAIN PIPELINE ${READ}`]: STORED, ...answers });

  test("a cancel ends the run it names on the server", async () => {
    const { server, run, cancel } = await slow();
    const ended = refusalOf(run(READ, { runId: "one", page: { unlimited: true } }));
    await until(() => server.running.size === 1);
    expect(await cancel("two")).toEqual({ cancelled: false });
    expect(await cancel("one")).toEqual({ cancelled: true });
    expect(await ended).toEqual({ kind: "cancelled", message: CANCELLED });
    expect(server.running.size).toBe(0);
    expect(await cancel("one")).toEqual({ cancelled: false });
  });

  test("a cancel in the same moment as the send is found by the server once the statement is there", async () => {
    const { server, run, cancel } = await slow();
    for (let each = 0; each < 5; each += 1) {
      const ended = refusalOf(run(READ, { runId: "one" }));
      // oxlint-disable-next-line no-await-in-loop -- one run after the other.
      if (each > 0) await Bun.sleep(each);
      // oxlint-disable-next-line no-await-in-loop -- as above.
      const [{ cancelled }, refused] = await Promise.all([cancel("one"), ended]);
      expect(cancelled).toBe(true);
      expect(refused.kind).toBe("cancelled");
    }
    expect(server.running.size).toBe(0);
  });

  test("the call's end is a cancel, and its deadline a timeout", async () => {
    const { server, run } = await slow();
    const abort = new AbortController();
    const ended = refusalOf(run(READ, {}, { signal: abort.signal }));
    await until(() => server.running.size === 1);
    abort.abort();
    expect(await ended).toEqual({ kind: "cancelled", message: CANCELLED });
    const late = await refusalOf(run(READ, {}, { deadlineMs: 1_200 }).then((answer) => readAll(answer)));
    expect(late.kind).toBe("timeout");
    expect(late.message).toStartWith("The read had not ended after 1 second and was stopped.");
    await until(() => server.running.size === 0);
  });

  test("an INSERT cannot be ended, and nothing is asked to do so", async () => {
    const { server, run, cancel } = await connected({ "INSERT*": silent });
    const ended = refusalOf(run("INSERT INTO t (a) VALUES (1)", { runId: "one" }));
    await until(() => server.running.size === 1);
    expect(await cancel("one")).toEqual({ cancelled: false });
    expect(await ended).toEqual({
      kind: "connection",
      message:
        "This server cannot stop an INSERT. It goes on until it is done or its time limit ends, and what it stores stays.",
    });
    expect(server.killed()).toEqual([]);
  });

  test.each([
    [394, "Query was cancelled", "cancelled", "Somebody stopped the statement on the server."],
    [159, "Timeout exceeded", "timeout", "The statement took longer than its time and was stopped."],
  ] as const)(
    "a CREATE that the server ended by itself with %i may have been carried out",
    async (code, words, kind, sentence) => {
      const { run } = await connected({ "CREATE*": errorAnswer(500, code, words) });
      expect(await refusalOf(run("CREATE VIEW a AS SELECT 1"))).toEqual({
        kind,
        message: `${sentence} The statement may have been carried out. Look at the data before you run it again.`,
      });
    },
  );

  test("a CREATE whose time ended says so, and that it may have been carried out", async () => {
    const { server, run } = await connected({ "CREATE*": silent });
    server.answers.set("KILL*", () => {
      for (const response of server.running.values()) {
        response.writeHead(500, { "x-timeplus-exception-code": "394" });
        response.end(exceptionText(394, "Query was cancelled"));
      }
      server.running.clear();
      return done;
    });
    expect(await refusalOf(run("CREATE VIEW a AS SELECT 1", {}, { deadlineMs: 1_200 }))).toEqual({
      kind: "timeout",
      message:
        "The statement's time ended. The server was asked to end this statement, and may have carried it out all the same. Look at the data before you run it again.",
    });
  });

  test("a CREATE that the server says it cancelled may have been carried out", async () => {
    const CREATE = "CREATE VIEW a AS SELECT 1";
    const { server, run, cancel } = await connected({ "CREATE*": silent });
    const ended = refusalOf(run(CREATE, { runId: "one" }));
    await until(() => server.running.size === 1);
    const [id = "", response] = [...server.running.entries()][0]!;
    server.answers.set("KILL*", () => {
      server.running.delete(id);
      response!.writeHead(500, { "x-timeplus-exception-code": "394" });
      response!.end("Code: 394. DB::Exception: Query was cancelled. (QUERY_WAS_CANCELLED) (version 3.0.33)");
      return done;
    });
    expect(await cancel("one")).toEqual({ cancelled: false });
    expect(await ended).toEqual({
      kind: "connection",
      message:
        "The server was asked to end this statement, and may have carried it out all the same. Look at the data before you run it again.",
    });
  });

  test("one that the server refuses is not one that succeeded", async () => {
    const { server, run, cancel } = await slow({ "KILL*": errorAnswer(500, 497, "Not enough privileges") });
    const ended = refusalOf(run(READ, { runId: "one" }));
    await until(() => server.running.size === 1);
    expect(await cancel("one")).toEqual({ cancelled: false });
    expect(await ended).toEqual({
      kind: "connection",
      message: "The server did not confirm the stop, so the statement may still run there. Look for it under Sessions.",
    });
  });

  test("one that is not answered at first is asked for again", async () => {
    let asked = 0;
    const { server, run, cancel } = await slow();
    const ended = refusalOf(run(READ, { runId: "one" }));
    await until(() => server.running.size === 1);
    const [id = "", response] = [...server.running.entries()][0]!;
    server.answers.set("KILL*", () => {
      asked += 1;
      if (asked < 3) return { status: 502, format: null, text: "" };
      server.running.delete(id);
      response!.destroy();
      return done;
    });
    expect(await cancel("one")).toEqual({ cancelled: true });
    expect((await ended).kind).toBe("cancelled");
    expect(asked).toBe(3);
  });

  test("a result closed after its first rows ends the read, and a close of the connection every run", async () => {
    const rows = Array.from({ length: 11_000 }, (_, at) => [String(at)]);
    const { server, run, close } = await slow({ [READ]: endless(["a int64"], { rows }) });
    const answer = await run(READ, { page: { unlimited: true } });
    expect((await pull(answer, 10)).rows).toHaveLength(10);
    await answer.results[0]?.close();
    expect(server.running.size).toBe(0);
    const ended = refusalOf(run(READ, { page: { unlimited: true } }).then((again) => readAll(again)));
    await until(() => server.running.size === 1);
    await close();
    expect(server.running.size).toBe(0);
    expect(["cancelled", "connection"]).toContain((await ended).kind as string);
    await until(() => server.sockets.open === 0);
  });

  test("two runs of one name are not", async () => {
    const { server, run, cancel } = await slow();
    const ended = refusalOf(run(READ, { runId: "one" }));
    await until(() => server.running.size === 1);
    expect((await refusalOf(run(READ, { runId: "one" }))).message).toContain("A run of this name is already running");
    await cancel("one");
    await ended;
  });
});

describe.each(VERSIONS)("the captured server %s", (version) => {
  test("is opened, listed, described, read and watched", async () => {
    const { server, handle, close } = await connected(capturedAnswers(version));
    const tree = (request: object) => record.objects!.tree!(handle, request as never, callContext());
    expect(await tree({ action: "containers" })).toMatchObject({ containers: { 0: { name: "default" } } });
    expect(await tree({ action: "containers", parent: ["default"] })).toEqual({ containers: [] });
    expect(await tree({ action: "count", container: ["default"] })).toMatchObject({ counts: { view: { count: 10 } } });
    expect(await tree({ action: "list", container: ["default"], kind: "view" })).toMatchObject({
      objects: { length: 10 },
    });
    expect(await tree({ action: "describe", path: ["default", "prices"], kind: "stream" })).toHaveProperty("detail");
    expect(await tree({ action: "describeMany", container: ["default"], kind: "view" })).toHaveProperty("details");
    const source = await record.objects!.source!(
      handle,
      { path: ["default", "ext_far"], kind: "external_stream" },
      callContext(),
    );
    expect(JSON.stringify(source)).toContain("password = '[HIDDEN]'");
    for (const panel of ["overview", "tables", "storage"]) {
      // oxlint-disable-next-line no-await-in-loop -- one panel after the other.
      expect(await record.monitoring!.panel!(handle, { panel } as never, callContext())).toHaveProperty(panel);
    }
    for (const panel of ["activeSessions", "slowQueries"]) {
      // oxlint-disable-next-line no-await-in-loop -- as above.
      expect(await record.monitoring!.panel!(handle, { panel, limit: 50 } as never, callContext())).toHaveProperty(
        panel,
      );
    }
    await close();
    await until(() => server.sockets.open === 0);
  });
});

test("the password is in no word of a failure", async () => {
  const { run } = await connected({ "*": errorAnswer(400, 36, `It says ${PASSWORD} and ${BASIC}`) });
  const { message } = await refusalOf(run(READ));
  for (const secret of [PASSWORD, BASIC]) expect(message).not.toContain(secret);
  const echoing = await connected({ "*": table(["a string"], [[BASIC]]) });
  await expect(record.objects!.tree!(echoing.handle, { action: "containers" }, callContext())).rejects.toThrow(
    "The server's answer repeats the Authorization header this connection signs in with, so it is not shown.",
  );
});
