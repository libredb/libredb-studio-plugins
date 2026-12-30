/** A run of the editor: what is sent for it, which answer is shown, how it pages, and what is said of one that failed. */
import { afterEach, describe, expect, test } from "bun:test";
import type { ExecuteRequest } from "@libredb/provider-sdk/calls";
import { type Answer, apiError, DONE, fakeServer, type Handler, page, setOf, sqlError } from "../helpers/fake-server";
import { ESCAPED_FUNCTIONS, READING_FUNCTIONS } from "../../src/functions";
import { firstForm } from "../helpers/forms";
import { callContext, openContext, type Opening, readAll, refusalOf, served } from "../helpers/served";

const closing: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  await Promise.all(closing.splice(0).map((close) => close()));
});

async function opened(answers: Readonly<Record<string, Handler>>, opening: Opening = {}) {
  const server = await fakeServer(answers);
  const record = served();
  const { handle } = await record.open(openContext(server.port, opening));
  closing.push(server.close, () => record.close(handle, callContext()));
  const execute = (statement: string, more: Partial<ExecuteRequest> = {}) =>
    record.console?.execute?.(
      handle,
      { statement, page: { offset: 0, limit: 100 }, ...more } as ExecuteRequest,
      callContext(),
    );
  const read = async (statement: string, more: Partial<ExecuteRequest> = {}) => {
    const answer = await execute(statement, more);
    if (answer === undefined) throw new Error("not served");
    const { rows, end } = await readAll(answer);
    const { results, warnings = [], pageApplied, boundApplied } = answer;
    return {
      columns: results[0]?.columns.map(({ name, type }) => `${name} ${type}`),
      rows,
      end,
      warnings: warnings.map(({ message }) => message),
      pageApplied,
      boundApplied,
    };
  };
  return { server, execute, read };
}

const SELECT = "SELECT a FROM t";
const numbers = (count: number) => ({
  columns: ["a INTEGER"],
  rows: Array.from({ length: count }, (_, at) => [String(at + 1)]),
});

describe("a read", () => {
  test("is sent once, with a mark behind it, where nothing of its answer is open", async () => {
    const { server, read } = await opened({ [SELECT]: numbers(2) });
    expect(await read(`${SELECT};`)).toMatchObject({
      columns: ["a INTEGER"],
      rows: [[1], [2]],
      warnings: [],
      pageApplied: true,
      boundApplied: undefined,
    });
    expect(server.executed()).toEqual([SELECT]);
    expect(server.requests.at(-1)?.sent).toMatch(/^SELECT a FROM t\n\/\*#TAG studio-[0-9a-f]{16}-1 \*\/$/);
  });

  test("is asked for again as text where a zero may be a null, and only that answer is shown", async () => {
    const { server, read } = await opened({
      [SELECT]: {
        columns: ["a INTEGER", "b VARCHAR(9)"],
        rows: [
          ["0", ""],
          [null, null],
          ["7", '{"x":1.0}'],
        ],
      },
    });
    expect(await read(SELECT)).toMatchObject({
      columns: ["a INTEGER", "b VARCHAR(9)"],
      rows: [
        [0, ""],
        [null, null],
        [7, '{"x":1.0}'],
      ],
      warnings: [],
    });
    expect(server.executed()).toEqual([
      SELECT,
      `WITH studio_rows (c1, c2) AS (${SELECT}\n) SELECT c1 || '' AS c1, CHAR(2) || c2 AS c2 FROM studio_rows`,
    ]);
    // The second read is the same run, under the same mark.
    expect(new Set(server.requests.flatMap(({ mark = [] }) => mark)).size).toBe(1);
  });

  test("shows bytes that read as JSON as the bytes they are", async () => {
    const { server, read } = await opened({
      [SELECT]: { columns: ["a VARBINARY(20)"], rows: [['{"a": 1.50, "a": 2}'], ["[1, 2]"], ["\u00ff"], [null]] },
    });
    expect((await read(SELECT)).rows).toEqual([
      [new Uint8Array(Buffer.from('{"a": 1.50, "a": 2}'))],
      [new Uint8Array(Buffer.from("[1, 2]"))],
      [new Uint8Array([255])],
      [null],
    ]);
    expect(server.executed()).toHaveLength(2);
  });

  test("shows an enumeration as it is stored, whichever read answers", async () => {
    const colours = (zero: string) => ({
      columns: ["a INTEGER", "colour VARCHAR(1)"],
      rows: [[zero, "g"]],
      shown: { g: "Green" },
    });
    const { server, read } = await opened({ [SELECT]: colours("7") });
    expect((await read(SELECT)).rows).toEqual([[7, "g"]]);
    server.answers.set(SELECT, colours("0"));
    expect((await read(SELECT)).rows).toEqual([[0, "g"]]);
    expect(server.executed()).toHaveLength(3);
  });

  test("keeps the first answer and says what is open where the server refuses the second", async () => {
    const zero = { columns: ["a INTEGER"], rows: [["0"]] };
    const { read } = await opened({
      [SELECT]: (request) => (request.sent?.startsWith("WITH") ? sqlError(-25, "no") : zero),
    });
    expect(await read(SELECT)).toMatchObject({ rows: [[0]], warnings: [expect.stringContaining("may be null")] });
  });

  test("keeps the first answer where the second has other columns, or none fits around it", async () => {
    const union = "SELECT a FROM t UNION SELECT b FROM u ORDER BY 1";
    const { server, read } = await opened({
      [SELECT]: (request) =>
        request.sent?.startsWith("WITH")
          ? { body: `{"status":{"errors":[]},"result":[{"columns":[],"content":[]}]}` }
          : { columns: ["a BIT"], rows: [["0"]] },
      [union]: { columns: ["a BIT"], rows: [["0"]] },
    });
    for (const statement of [SELECT, union]) {
      // oxlint-disable-next-line no-await-in-loop -- one run after the other, so the requests are in order.
      expect((await read(statement)).warnings).toEqual([expect.stringContaining("null BIT as false")]);
    }
    expect(server.executed()).toHaveLength(3);
  });

  test("a failure of the second read that is no refusal is the run's", async () => {
    const { execute } = await opened({
      [SELECT]: (request) => (request.sent?.startsWith("WITH") ? page(500) : { columns: ["a BIT"], rows: [["0"]] }),
    });
    expect(await refusalOf(execute(SELECT))).toMatchObject({ kind: "database" });
  });

  test("is asked for as text where the API cannot write its answer", async () => {
    const { server, read, execute } = await opened({
      "SELECT v FROM t": { columns: ["v VECTOR(3)"], rows: [["1,2,3"]] },
      "SELECT d FROM t": { columns: ["d DOUBLE"], rows: [["NAN"], ["-INF"], ["1.5"]] },
      "SELECT v FROM t UNION SELECT v FROM u ORDER BY 1": { columns: ["v VECTOR(3)"], rows: [["1,2,3"]] },
    });
    expect((await read("SELECT v FROM t")).rows).toEqual([["1,2,3"]]);
    expect(server.executed()[1]).toBe("WITH studio_rows AS (SELECT v FROM t\n) SELECT * FROM studio_rows WHERE 1 = 0");
    expect((await read("SELECT d FROM t")).rows).toEqual([[NaN], [-Infinity], [1.5]]);
    expect((await refusalOf(execute("SELECT v FROM t UNION SELECT v FROM u ORDER BY 1"))).message).toContain(
      "cannot write a value of this answer",
    );
  });

  test("that the server refuses in every form says what it said first", async () => {
    const { execute } = await opened({
      [SELECT]: ({ sent = "" }) =>
        sent.includes("WHERE 1 = 0") ? sqlError(-1, "no") : { columns: ["v VECTOR(3)"], rows: [["1"]] },
    });
    expect((await refusalOf(execute(SELECT))).message).toContain("cannot write a value of this answer");
  });
});

test("a read whose error is one of a moment says that it may be answered when it is run again", async () => {
  const write = "INSERT INTO t (a) VALUES (1)";
  const broken = sqlError(-400, "Unexpected: <INVALID OREF>fictional+1^x");
  const { server, execute } = await opened({ [SELECT]: broken, [write]: broken });
  expect((await refusalOf(execute(SELECT))).message).toEndWith("This read may be answered when you run it again.");
  expect((await refusalOf(execute(write))).message).toEndWith("(SQLCODE -400).");
  expect(server.executed()).toEqual([SELECT, write]);
});

describe("a page", () => {
  const paged = (offset: number, limit: number) => ({ page: { offset, limit } });

  test("is the most rows the server is asked for, and one row more says whether there are others", async () => {
    const { server, read } = await opened({ [SELECT]: numbers(5) });
    expect(await read(SELECT, paged(0, 2))).toMatchObject({ rows: [[1], [2]], pageApplied: true, end: undefined });
    expect(await read(SELECT, paged(2, 2))).toMatchObject({ rows: [[3], [4]], pageApplied: true });
    expect(await read(SELECT, paged(4, 2))).toMatchObject({ rows: [[5]], pageApplied: true });
    expect(await read(SELECT, paged(8, 2))).toMatchObject({ rows: [], pageApplied: true });
    expect(server.requests.flatMap(({ max = [] }) => max)).toEqual(["3", "5", "7", "11"]);
  });

  test("as long as the rest of the statement knows how many rows there are, and a shorter one does not", async () => {
    const { execute } = await opened({ [SELECT]: numbers(5) });
    const counts = await Promise.all(
      [5, 4].map(async (limit) => (await execute(SELECT, paged(0, limit)))?.results[0]?.rowCount),
    );
    expect(counts).toEqual([5, undefined]);
  });

  test("may end at row 100,000", async () => {
    const { server, read } = await opened({ [SELECT]: numbers(1) });
    expect((await read(SELECT, paged(99_900, 100))).rows).toEqual([]);
    expect(server.requests.at(-1)?.max).toBe("100001");
  });

  test("a second read is asked for the same rows, and its page is cut the same", async () => {
    const { server, read } = await opened({
      [SELECT]: { columns: ["a INTEGER"], rows: [["1"], ["2"], [null], ["0"], ["5"]] },
    });
    expect((await read(SELECT, paged(2, 2))).rows).toEqual([[null], [0]]);
    expect(server.requests.flatMap(({ max = [] }) => max)).toEqual(["5", "5"]);
  });

  test("without a limit it is 100,000 rows, and says where there are more", async () => {
    const { server, read } = await opened({ [SELECT]: numbers(3), many: DONE });
    expect(await read(SELECT, { page: { unlimited: true } })).toMatchObject({
      pageApplied: false,
      boundApplied: undefined,
    });
    expect(server.requests.at(-1)?.max).toBe("100001");
    server.answers.set(SELECT, numbers(100_002));
    const { rows, boundApplied } = await read(SELECT, { page: { unlimited: true } });
    expect(rows).toHaveLength(100_000);
    expect(boundApplied).toBe(true);
  });

  test("behind row 100,000, and a later one of no read, sends nothing", async () => {
    const { server, execute } = await opened({});
    const sent = server.requests.length;
    expect((await refusalOf(execute(SELECT, paged(99_950, 51)))).message).toContain("behind row 100,000");
    for (const statement of ["CALL T.P()", "SELECT T.F(1)", "INSERT INTO t (a) VALUES (1)"]) {
      // oxlint-disable-next-line no-await-in-loop -- one after the other, so a failure names its statement.
      expect(await refusalOf(execute(statement, paged(100, 100)))).toMatchObject({
        kind: "refused-before-send",
        outcome: "not-sent",
      });
    }
    expect(server.requests).toHaveLength(sent);
  });
});

describe("another statement", () => {
  test("is sent as it is, and one without a result says that it is done and no row count", async () => {
    const statements = ["INSERT INTO t (a) VALUES (1)", "CREATE TABLE t (a INTEGER)", "UPDATE t SET a = 1"];
    const { server, read } = await opened(Object.fromEntries(statements.map((sql) => [sql, DONE])));
    for (const statement of statements) {
      // oxlint-disable-next-line no-await-in-loop -- one run after the other, so the requests are in order.
      expect(await read(statement)).toMatchObject({
        columns: [],
        rows: [],
        warnings: ["Done. The server names no row count."],
        pageApplied: false,
      });
    }
    expect(server.executed()).toEqual(statements);
    expect(server.requests.slice(1).map(({ mark }) => mark !== undefined)).toEqual([true, false, true]);
  });

  test("with an open value is not run again for it", async () => {
    const { server, read } = await opened({ "CALL T.P()": { columns: ["a INTEGER"], rows: [["0"]] } });
    expect(await read("CALL T.P()")).toMatchObject({
      rows: [[0]],
      pageApplied: false,
      warnings: [expect.stringContaining("may be null")],
    });
    expect(server.executed()).toEqual(["CALL T.P()"]);
  });

  test("a SELECT that calls a stored function is none that may be run again, whatever its answer leaves open", async () => {
    const { server, read, execute } = await opened({
      "SELECT T.F(1)": { columns: ["a INTEGER"], rows: [["0"]] },
      "SELECT T.V(1)": { columns: ["v VECTOR(3)"], rows: [["1,2,3"]] },
    });
    expect((await read("SELECT T.F(1)")).warnings).toEqual([expect.stringContaining("may be null")]);
    const unwritten = await refusalOf(execute("SELECT T.V(1)"));
    expect(unwritten.message).toContain("cannot write a value of this answer");
    expect(unwritten.message).toEndWith("Look at the data before you run it again.");
    expect(server.executed()).toEqual(["SELECT T.F(1)", "SELECT T.V(1)"]);
  });

  test("that is no read and whose answer cannot be read says that it may have been carried out", async () => {
    const sets = Array(101).fill('{"columns":[],"content":[]}').join(",");
    const many: Answer = { body: `{"status":{"errors":[]},"console":[],"result":[${sets}]}` };
    const failed = apiError("ERROR #5002: ObjectScript error: <MAXSTRING>fictional+1^x", 5_002);
    const { execute } = await opened({ "CALL T.P()": many, "CALL T.Q()": failed, [SELECT]: many });
    for (const statement of ["CALL T.P()", "CALL T.Q()"]) {
      // oxlint-disable-next-line no-await-in-loop -- one after the other, so a failure names its statement.
      expect((await refusalOf(execute(statement))).message).toEndWith(
        "The statement may have been carried out. Look at the data before you run it again.",
      );
    }
    expect((await refusalOf(execute(SELECT))).message).not.toContain("carried out");
  });

  test.each([204, 408])(
    "that is answered with HTTP %d may have been carried out, and a read says nothing of it",
    async (status) => {
      const { execute } = await opened({ "INSERT INTO t (a) VALUES (1)": page(status), [SELECT]: page(status) });
      const { message } = await refusalOf(execute("INSERT INTO t (a) VALUES (1)"));
      expect(message).toContain(`HTTP ${status}`);
      expect(message).toEndWith("The statement may have been carried out. Look at the data before you run it again.");
      expect((await refusalOf(execute(SELECT))).message).not.toContain("carried out");
    },
  );

  test("a name of a run is free again behind its end", async () => {
    const { read, execute } = await opened({ [SELECT]: numbers(1) });
    await read(SELECT, { runId: "r" });
    await refusalOf(execute("SELECT b FROM none", { runId: "r" }));
    expect((await read(SELECT, { runId: "r" })).rows).toEqual([[1]]);
  });

  test("with several result sets shows the first and says so", async () => {
    const set = setOf(numbers(1), firstForm);
    const { read } = await opened({
      "CALL T.P()": { body: `{"status":{"errors":[]},"console":[],"result":[${set},${set}]}` },
    });
    expect(await read("CALL T.P()")).toMatchObject({
      rows: [[1]],
      warnings: [expect.stringContaining("answered 2 result sets")],
    });
  });

  test("that writes is refused on a read-only connection, and nothing is sent", async () => {
    const { server, execute } = await opened({}, { policy: { refuseWrites: true } });
    const sent = server.requests.length;
    for (const statement of ["DELETE FROM t", "SELECT T.F(1)", "CALL T.P()"]) {
      // oxlint-disable-next-line no-await-in-loop -- one after the other, so a failure names its statement.
      expect(await refusalOf(execute(statement))).toMatchObject({ kind: "refused-before-send", outcome: "not-sent" });
      // oxlint-disable-next-line no-await-in-loop -- as above.
      expect(await refusalOf(execute(statement, { plan: true }))).toMatchObject({ outcome: "not-sent" });
    }
    expect(server.requests).toHaveLength(sent);
  });

  test("a read-only connection changes nothing through a stored name or a comment that is over sooner", async () => {
    const texts = (name: string) => [
      `SELECT ${name}(1)`,
      `SELECT a FROM t WHERE ${name} (1) = 1`,
      `SELECT {fn ${name}(1)}`,
      `SELECT * FROM ${name}(1)`,
      `SELECT * FROM t JOIN ${name}(1) ON 1 = 1`,
      `SELECT * FROM {fn ${name}(1)}`,
    ];
    const hidden = ["/*/ DELETE FROM t /**/ SELECT 1 AS a", "/*/ INSERT INTO t (a) /**/ SELECT 1 AS a"];
    const [readOnly, open] = [await opened({}, { policy: { refuseWrites: true } }), await opened({})];
    const names = [...READING_FUNCTIONS, ...ESCAPED_FUNCTIONS];
    for (const { server, execute } of [readOnly, open]) {
      for (const [name, statement] of [
        ...names.flatMap((name) => texts(name).map((text) => [name, text] as const)),
        ...hidden.map((text) => ["", text] as const),
      ]) {
        server.stored = name;
        // oxlint-disable-next-line no-await-in-loop -- the stored name is the one of this statement.
        await refusalOf(execute(statement));
      }
    }
    expect(readOnly.server.changed).toEqual([]);
    expect(readOnly.server.executed().length).toBeGreaterThan(names.length);
    // The same texts on a connection that may write, so the server above would have told of one.
    expect(open.server.changed).toHaveLength(names.length * 3 + ESCAPED_FUNCTIONS.length * 2);
  });

  test("whose end is not known is open, and is never sent again", async () => {
    const write = "UPDATE t SET a = 2";
    const lost: Handler = (_, response) => void response.destroy();
    const { server, execute } = await opened({ [write]: lost, [SELECT]: lost });
    expect((await refusalOf(execute(write))).message).toEndWith(
      "The statement may have been carried out. Look at the data before you run it again.",
    );
    expect((await refusalOf(execute(SELECT))).message).not.toContain("carried out");
    expect(server.executed()).toEqual([write, SELECT]);
  });
});

describe("a plan", () => {
  test("is EXPLAIN in front of the statement, without a mark", async () => {
    const { server, read } = await opened({
      [`EXPLAIN ${SELECT}`]: { columns: ["Plan VARCHAR(50)"], rows: [["<plans>\r\n   Cost: 0\r\n   \r\n</plans>"]] },
    });
    // The server writes the plan as one text, and each line of it is a row here.
    expect(await read(`${SELECT};`, { plan: true })).toMatchObject({
      columns: ["Plan VARCHAR(50)"],
      rows: [["<plans>"], ["   Cost: 0"], ["</plans>"]],
      pageApplied: false,
      warnings: [],
    });
    expect(server.requests.at(-1)?.sent).toBe(`EXPLAIN ${SELECT}`);
  });

  test("is there for no other statement, and its failure is told as it is", async () => {
    const { server, execute } = await opened({});
    const sent = server.requests.length;
    for (const statement of ["INSERT INTO t (a) VALUES (1)", `EXPLAIN ${SELECT}`, "CREATE TABLE t (a INTEGER)"]) {
      // oxlint-disable-next-line no-await-in-loop -- one after the other, so a failure names its statement.
      expect((await refusalOf(execute(statement, { plan: true }))).message).toContain("no other statement");
    }
    expect(server.requests).toHaveLength(sent);
    expect((await refusalOf(execute(SELECT, { plan: true }))).message).toContain("not found (SQLCODE -30)");
  });
});
