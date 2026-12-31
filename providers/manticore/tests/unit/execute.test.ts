/** One run of the editor over a real socket: what goes out, what comes back of it, and how a failure is told. */
import { afterEach, describe, expect, test } from "bun:test";
import { ROW_MAX_PARTS, staysText } from "@libredb/provider-sdk/calls";
import type { RunSession } from "../../src/execute";
import {
  CONNECTION_ID,
  DENIED,
  errorAnswer,
  type FakeServer,
  fakeServer,
  type Handler,
  meta,
  set,
  sets,
  table,
  written,
} from "../helpers/fake-server";
import { captured } from "../helpers/captures";
import { refusal, run, sessionOf } from "../helpers/runs";

const closes: (() => unknown)[] = [];
afterEach(async () => {
  await Promise.all(closes.splice(0).map((close) => close()));
});

async function serving(answers: Readonly<Record<string, Handler>>, more: Partial<RunSession> = {}) {
  const server: FakeServer = await fakeServer(answers);
  const session = sessionOf(server.port, more);
  closes.push(
    () => session.client.close(),
    () => server.close(),
  );
  return { server, session };
}

const ids = (count: number, from = 1) =>
  set(
    ["id:long long"],
    Array.from({ length: count }, (_, at) => [from + at]),
  );
const PAGED = "SELECT id FROM t LIMIT 0,51;SHOW META";
const MAYBE = "The statement may have been carried out. Look at the data before you run it again.";

describe("a write only the second process carries out", () => {
  const NOT_REAL_TIME = "table 't' is not found, or not real-time";
  const noKind = (near: string) => `P01: syntax error, unexpected identifier, expecting USER near '${near}'`;
  const asTyped = (word: string, near: string) =>
    `P01: syntax error, unexpected ${word}, expecting VALUES near '${near}'`;

  // Each with what 27.1.5, 29.9.0 and 32.1.3 answer where Buddy is not there, or stopped on the way.
  test.each([
    ["REPLACE INTO t SELECT id FROM b", asTyped("SELECT", "SELECT id FROM b")],
    ["replace into t (id) select id from b", asTyped("SELECT", "select id from b")],
    ["REPLACE INTO t SET n=5 WHERE id=1", asTyped("SET", "SET n=5 WHERE id=1")],
    ["CREATE TABLE t LIKE b WITH DATA", "P03: syntax error, unexpected tablename, expecting $end near 'WITH DATA'"],
    [
      "CREATE TABLE t (n int) shards='2' rf='1'",
      "table 't': CREATE TABLE failed: 'shards' and 'rf' options require Buddy",
    ],
    ["CREATE SOURCE q (id bigint) type='kafka'", noKind("SOURCE q (id bigint) type='kafka'")],
    ["CREATE MATERIALIZED VIEW v TO t AS SELECT id FROM q", noKind("MATERIALIZED VIEW v TO t AS SELECT id FROM q")],
    ["ALTER TABLE t RENAME b", "P03: syntax error, unexpected tablename, expecting '=' near 'b'"],
    ["ALTER TABLE t local='a' local='b'", NOT_REAL_TIME],
    ["alter table `t` /* c */ agent='h:9312:a'", NOT_REAL_TIME],
    [
      "ALTER MATERIALIZED VIEW v suspended=1",
      "P03: syntax error, unexpected tablename, expecting CLUSTER or RTINDEX or TABLE near 'MATERIALIZED VIEW v suspended=1'",
    ],
    ["DROP TABLE t", "can not drop table 't' because it contains system table"],
    ["DROP SOURCE q", noKind("SOURCE q")],
    ["DROP CHAT MODEL m", noKind("CHAT MODEL m")],
    ["TRUNCATE TABLE t", "TRUNCATE RTINDEX requires an existing RT table"],
    ["BACKUP TABLE t TO /tmp", "P02: syntax error, unexpected identifier near 'BACKUP'"],
    ["BACKUP TABLE t TO /tmp", "BACKUP requires Manticore Buddy"],
    ["INSERT INTO t (id) VALUES (1)", "table 't' absent"],
    ["REPLACE INTO t (id) VALUES (1)", "table 't' absent"],
  ])("is left open where the server refuses it itself: %s, %s", async (statement, error) => {
    const { session } = await serving({ [statement]: errorAnswer(error) });
    const { kind, message, facts } = await refusal(run(session, statement));
    expect([kind, message, facts.unsettled]).toEqual(["query", `${error}. ${MAYBE}`, true]);
  });

  test.each([
    ["REPLACE INTO t SELECT id FROM b", "Failed to parse REPLACE SELECT query"],
    ["REPLACE INTO t SELECT id FRM b", asTyped("SELECT", "SELECT id FRM b")],
    [
      "REPLACE t SELECT id FROM b",
      "P01: syntax error, unexpected identifier, expecting INTO near 't SELECT id FROM b'",
    ],
    ["REPLACE INTO t SET id=1, n=5", asTyped("SET", "SET id=1, n=5")],
    ["INSERT INTO t (id) SELECT id FROM b", asTyped("SELECT", "SELECT id FROM b")],
    ["REPLACE INTO t (id) VALUES (1", "P01: syntax error, unexpected $end near '1'"],
    ["INSERT INTO t (id) VALUES (1", "P01: syntax error, unexpected $end near '1'"],
    ["REPLACE INTO t (id, s) VALUES (1, 'a select b'", "P01: syntax error, unexpected $end near '1'"],
    ["CREATE TABLE t (n in)", "P03: unknown column type 'in' near ')'"],
    [
      "CREATE TABLE data (s text) morphology=stem_en",
      "P03: syntax error, unexpected tablename, expecting string near 'stem_en'",
    ],
    ["CREATE TABLE t (n int) shards=2 rf=1", "P03: syntax error, unexpected integer, expecting string near '2 rf=1'"],
    [
      "CREATE TABLE t AS SELECT * FROM data",
      "P03: syntax error, unexpected AS, expecting $end near 'AS SELECT * FROM data'",
    ],
    ["ALTER TABLE t RENAME COLUMN n TO m", "P03: syntax error, unexpected COLUMN, expecting '=' near 'COLUMN n TO m'"],
    ["ALTER TABLE rename ADD COLUMN n in", "P03: syntax error, unexpected tablename near 'in'"],
    ["ALTER TABLE t RENAME", "P03: syntax error, unexpected $end, expecting '=' near 'RENAME'"],
    ["ALTER TABLE t local=a", "P03: syntax error, unexpected tablename, expecting string near 'a'"],
    ["ALTER TABLE t ADD COLUMN n int", NOT_REAL_TIME],
    ["DROP TABLE t", "DROP TABLE failed: unknown table 't'"],
    ["UPDATE t SET n=", "P01: syntax error, unexpected $end near '='"],
    ["UPDATE t SET n=1 WHERE id=1", "table 't' absent"],
    ["DELETE FROM t WHERE id=1", "table 't' absent"],
  ])("is told as refused where nothing was done: %s, %s", async (statement, error) => {
    const { session } = await serving({ [statement]: errorAnswer(error) });
    expect((await refusal(run(session, statement))).message).toBe(`${error}.`);
  });
});

describe("a run", () => {
  test("asks for its connection's number first and sends the statement over the same one", async () => {
    const { server, session } = await serving({ [PAGED]: sets(ids(3), meta(3)) });
    expect(await run(session, "SELECT id FROM t;")).toEqual({
      rows: [[[1], [2], [3]]],
      counts: [3],
      columns: [["id:bigint"]],
      warnings: [],
      pageApplied: true,
      boundApplied: false,
    });
    expect(server.requests.map(({ sql }) => sql)).toEqual([CONNECTION_ID, PAGED]);
    expect(new Set(server.requests.map(({ connection }) => connection)).size).toBe(1);
  });

  test("shows a document and a list as the text the server wrote, a small one and one of more items than a row may hold as values", async () => {
    const items = Array.from({ length: ROW_MAX_PARTS + 1 }, (_, at) => at % 10).join();
    const rows = [
      ['{"a":{"b":[1,2.500000,null]}}', "1,2,3"],
      [`{"a":[${items}],"b":[${items}]}`, items],
    ];
    expect(staysText(rows[0] as string[])).toBe(false);
    expect(staysText(rows[1] as string[])).toBe(true);
    const { session } = await serving({
      ["SELECT j, m FROM t LIMIT 0,51;SHOW META"]: sets(set(["j:string", "m:string"], rows), meta(2)),
    });
    expect(await run(session, "SELECT j, m FROM t")).toMatchObject({ rows: [rows], warnings: [] });
  });

  test("has a connection no other run has, and leaves none open", async () => {
    const { server, session } = await serving({ [PAGED]: sets(ids(1), meta(1)) });
    await Promise.all([run(session, "SELECT id FROM t"), run(session, "SELECT id FROM t")]);
    await run(session, "SELECT id FROM t");
    await Bun.sleep(30);
    expect(new Set(server.requests.map(({ connection }) => connection)).size).toBe(3);
    expect(server.sockets.open).toBe(0);
  });

  test("goes on without the number where the user may not ask for it, and ends with nothing sent where it fails", async () => {
    const { server, session } = await serving({ [CONNECTION_ID]: DENIED, "DELETE FROM t WHERE id=1": written(1) });
    expect((await run(session, "DELETE FROM t WHERE id=1")).counts).toEqual([1]);
    for (const answer of [errorAnswer("no"), table(["a:long"]), table(["a"], [["x"]]), table(["a:long"], [[1], [2]])]) {
      server.answers.set(CONNECTION_ID, answer);
      // oxlint-disable-next-line no-await-in-loop -- one after the other.
      const { message } = await refusal(run(session, "DELETE FROM t WHERE id=1"));
      expect(message).not.toContain(MAYBE);
    }
    expect(server.sent()).toHaveLength(1);
  });

  test("a full page and a later one do not say how many rows there are", async () => {
    const { server, session } = await serving({ "SELECT id FROM t LIMIT 0,3;SHOW META": sets(ids(3), meta(9)) });
    server.answers.set("SELECT id FROM t LIMIT 3,3;SHOW META", sets(ids(1, 4), meta(4)));
    expect((await run(session, "SELECT id FROM t", { page: { limit: 3, offset: 0 } })).counts).toEqual([undefined]);
    expect((await run(session, "SELECT id FROM t", { page: { limit: 3, offset: 3 } })).counts).toEqual([undefined]);
  });

  test("every row is the first million, and one more says that there are others", async () => {
    const all = "SELECT id FROM t LIMIT 0,1000001 OPTION max_matches=1000001;SHOW META";
    const { server, session } = await serving({ [all]: sets(ids(5), meta(5)) });
    expect(await run(session, "SELECT id FROM t", { page: { unlimited: true } })).toMatchObject({
      counts: [5],
      pageApplied: false,
      boundApplied: false,
    });
    server.answers.set(
      all,
      sets(
        `{"columns":[{"a":{"type":"long"}}],"data":[${'{"a":1},'.repeat(1_000_000)}{"a":1}],"total":1000001,"error":""}`,
        meta(2_000_000),
      ),
    );
    const { rows, ...rest } = await run(session, "SELECT id FROM t", { page: { unlimited: true } });
    expect(rows[0]).toHaveLength(1_000_000);
    expect(rest).toMatchObject({
      counts: [undefined],
      boundApplied: true,
      warnings: ["These are the first 1,000,000 rows, the most this package asks for."],
    });
  });

  test("facets are results of their own behind the search", async () => {
    const text = "SELECT id FROM t  LIMIT 0,51 FACET n;SHOW META";
    const { session } = await serving({
      [text]: sets(ids(2), set(["n:long", "count(*):long long"], [[7, 2]]), meta(2)),
    });
    expect(await run(session, "SELECT id FROM t FACET n")).toMatchObject({
      rows: [[[1], [2]], [[7, 2]]],
      columns: [["id:bigint"], ["n:integer", "count(*):bigint"]],
      warnings: [
        "The server answered 2 results, and LibreDB Studio shows the first. For what a FACET counts, run a search with GROUP BY of its own.",
      ],
    });
  });

  test("counts of more groups than the server keeps are told to be too small", async () => {
    const grouped = "SELECT id FROM t GROUP BY id";
    const { session } = await serving({
      [`${grouped} LIMIT 0,51;SHOW META`]: sets(ids(51), meta(14_000)),
      [`${grouped} LIMIT 60;SHOW META`]: sets(ids(5), meta(14_000)),
    });
    for (const text of [grouped, `${grouped} LIMIT 60`]) {
      // oxlint-disable-next-line no-await-in-loop -- one after the other.
      const { warnings } = await run(session, text);
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toStartWith("This search makes more groups than the 1,000 the server keeps at a time");
    }
  });

  test("the warnings of every set and of what stands behind them are told, each once", async () => {
    const { server, session } = await serving({
      [PAGED]: sets(set(["id:long"], [], { warning: "one" }), meta(0, { warning: "query was killed" })),
      "INSERT INTO t (id) VALUES (1)": written(1, "cut"),
      "REPLACE INTO t (id) VALUES (1)": written(1),
    });
    expect((await run(session, "SELECT id FROM t")).warnings).toEqual(["one", "query was killed"]);
    expect(await run(session, "INSERT INTO t (id) VALUES (1)")).toMatchObject({
      counts: [1],
      columns: [[]],
      warnings: ["cut"],
    });
    server.answers.set(PAGED, sets(ids(2), meta(100)));
    expect((await run(session, "SELECT id FROM t")).warnings[0]).toStartWith(
      "The search found 100 rows, and only 2 of the 51",
    );
  });
});

describe("an answer that is none to what was asked", () => {
  test.each([
    [
      "more rows than the page",
      sets(ids(52), meta(52)),
      "query",
      "The server answered more rows than the page asked for",
    ],
    ["no rows at all", written(), "connection", "This address did not answer as Manticore does."],
    ["an error", errorAnswer("no such table 't'"), "query", "no such table 't'."],
  ])("%s", async (_name, answer, kind, sentence) => {
    const { session } = await serving({ [PAGED]: answer });
    const found = await refusal(run(session, "SELECT id FROM t"));
    expect(found.kind).toBe(kind as "query");
    expect(found.message).toStartWith(sentence);
  });

  const JOINED = "FROM types LEFT JOIN parts ON types.id=parts.tid ORDER BY id ASC";
  const joined = (list: string) => `SELECT ${list} ${JOINED} LIMIT 0,51;SHOW META`;
  const short = (names: string, full: string, ...others: readonly string[]) =>
    `{"columns":[${names
      .split(" ")
      .map((name) => `{"${name}":{"type":"long"}}`)
      .join()}],"data":[${[full, ...others].join()}],"total":2,"error":""}`;

  test("values a LEFT JOIN may have put under another column are not shown", async () => {
    const real = captured("32.1.3", "LEFT JOIN");
    const { session } = await serving({
      [real.sql.replace("0,100", "0,51")]: { body: real.text },
      [joined("x, types.n")]: sets(short("x types.n", '{"x":6,"types.n":7}', '{"x":0}'), meta(2)),
      [joined("types.n, parts.a, parts.a+n")]: sets(
        short("types.n parts.a parts.a+n", '{"types.n":6,"parts.a":2,"parts.a+n":8}', '{"types.n":4,"parts.a":4}'),
        meta(2),
      ),
      [joined("types.n, count(*)")]: sets(short("types.n count(*)", '{"types.n":6}'), meta(2)),
      [`SELECT types.n ${JOINED}  LIMIT 0,51 FACET types.n;SHOW META`]: sets(
        ids(1),
        short("types.n count(*)", '{"types.n":6}'),
        meta(1),
      ),
    });
    for (const list of [
      "types.id, parts.name, types.n",
      "x, types.n",
      "types.n, parts.a, parts.a+n",
      "types.n, count(*)",
      "types.n",
    ]) {
      const facet = list === "types.n" ? " FACET types.n" : "";
      // oxlint-disable-next-line no-await-in-loop -- one after the other.
      const { kind, message } = await refusal(run(session, `SELECT ${list} ${JOINED}${facet}`));
      expect([kind, message.split(".")[0]]).toEqual([
        "query",
        "A row of this answer has fewer values than columns, and the server does not say which ones it left out",
      ]);
    }
  });

  test("and those whose columns are the last ones are null", async () => {
    const { session } = await serving({
      [joined("types.n, parts.a, `Parts`.b")]: sets(
        short("types.n parts.a parts.b", '{"types.n":1,"parts.a":2,"parts.b":3}', '{"types.n":4}'),
        meta(2),
      ),
      [joined("parts.a, parts.b")]: sets(short("parts.a parts.b", '{"parts.a":2,"parts.b":3}', "{}"), meta(2)),
    });
    expect((await run(session, `SELECT types.n, parts.a, \`Parts\`.b ${JOINED}`)).rows).toEqual([
      [
        [1, 2, 3],
        [4, null, null],
      ],
    ]);
    expect((await run(session, `SELECT parts.a, parts.b ${JOINED}`)).rows).toEqual([
      [
        [2, 3],
        [null, null],
      ],
    ]);
  });
});

describe("a statement that is sent once", () => {
  test("a write whose connection breaks is told as open, and a read is not", async () => {
    const broken: Handler = (_, response) => void response.destroy();
    const { server, session } = await serving({ "*": broken });
    server.answers.set("DELETE FROM t WHERE id=1", broken);
    const write = await refusal(run(session, "DELETE FROM t WHERE id=1"));
    expect([write.kind, write.message.endsWith(MAYBE)]).toEqual(["connection", true]);
    expect((await refusal(run(session, "SELECT id FROM t"))).message).not.toContain(MAYBE);
    expect(server.sent()).toHaveLength(2);
  });

  test("a write whose answer cannot be read is told as open", async () => {
    for (const answer of [table(["a:long"], [[{ bare: "x" }]]), { body: "<html>" }]) {
      // oxlint-disable-next-line no-await-in-loop -- one server after the other.
      const { session } = await serving({ "REPLACE INTO t SELECT id FROM b": answer });
      // oxlint-disable-next-line no-await-in-loop -- as above.
      expect((await refusal(run(session, "REPLACE INTO t SELECT id FROM b"))).message).toEndWith(MAYBE);
    }
  });

  test("a write the server refused is told in its words, and one that failed in a part of it as open", async () => {
    const { session } = await serving({
      "UPDATE t SET title='x' WHERE id=1": errorAnswer(
        "table t: attribute 'title' can not be updated (full-text field)",
      ),
      "REPLACE INTO t SELECT id FROM b": errorAnswer("Chunk insert failed: no"),
    });
    expect((await refusal(run(session, "UPDATE t SET title='x' WHERE id=1"))).message).toEndWith(
      "Write the whole row with REPLACE INTO.",
    );
    expect((await refusal(run(session, "REPLACE INTO t SELECT id FROM b"))).message).toEndWith(MAYBE);
  });

  test("a refused statement sends nothing, on either kind of connection", async () => {
    const { server, session } = await serving({});
    const guarded = { ...session, readOnly: true };
    for (const text of ["BEGIN", "SELECT 1; SELECT 2", "SELECT * FROM t.@name"]) {
      // oxlint-disable-next-line no-await-in-loop -- one after the other.
      expect((await refusal(run(session, text))).kind).toBe("refused-before-send");
    }
    expect((await refusal(run(guarded, "DELETE FROM t WHERE id=1"))).kind).toBe("refused-before-send");
    expect((await refusal(run(session, "SELECT id FROM t", { page: { limit: 9, offset: 1_000_000 } }))).kind).toBe(
      "offset-unsupported",
    );
    expect(server.requests).toEqual([]);
    expect(server.sockets.dialled).toBe(0);
  });
});
