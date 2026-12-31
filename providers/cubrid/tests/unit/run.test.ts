/**
 * One statement from its text to the end of its rows, against a broker that answers what each test says: the pages and
 * the fetches, what is committed and closed behind it, and what a failure, a lost connection and a stop leave.
 */
import { describe, expect, spyOn, test } from "bun:test";
import { envReader } from "@libredb/provider-sdk/calls";
import { COMMIT_UNANSWERED, connectionError, LOST_WHILE_RUNNING, MalformedError } from "../../src/errors";
import { cubridProviderImpl } from "../../src/provider";
import { Run } from "../../src/run";
import { COMMIT_TIMEOUT_MS, Session } from "../../src/session";
import type { Lease } from "../../src/sessions";
import type { Broker, Script } from "../helpers/broker";
import { connected, sentTo, until } from "../helpers/connected";
import { PASSWORD } from "../helpers/endpoint";
import { callContext, type CallOptions, openContext, refusalOf, rowsOf } from "../helpers/served";
import { COLLECTION, collectionOf, errorOf, int, locatorOf, TYPE, type WireColumn } from "../helpers/wire";

const NUMBER = [{ name: "N", type: TYPE.integer }];
const numbers = (count: number): number[][] => Array.from({ length: count }, (_, index) => [index]);
/** The numbers up to `count`, `pageRows` of them in each answer. */
const counting = (count: number, pageRows: number): Script => ({ columns: NUMBER, rows: numbers(count), pageRows });
const all = { page: { unlimited: true } } as const;
const readOnly = { policy: { refuseWrites: true } };
const slowly = (statement: string): Script => (statement.startsWith("SLOW") ? { runsFor: 5_000 } : {});

describe("the rows", () => {
  test("come as they are asked for, whatever number the server puts into an answer", async () => {
    const { broker, on } = await connected(() => counting(1_000, 7));
    expect(await on.rows("SELECT n FROM t", all)).toEqual(numbers(1_000));
    const fetches = broker.requests.filter(({ fn }) => fn === 8).map(({ args }) => args[1]?.readInt32BE());
    expect(fetches.slice(0, 3)).toEqual([8, 15, 22]);
    expect(fetches).toHaveLength(Math.ceil(1_000 / 7) - 1);
  });

  test("of a page are as many as were asked for, and no more of them are fetched", async () => {
    const { broker, on } = await connected(() => counting(1_000, 7));
    const { results, pageApplied } = await on.execute("SELECT n FROM t", { page: { limit: 10, offset: 0 } });
    expect(pageApplied).toBe(true);
    expect(await rowsOf(results[0])).toEqual(numbers(10));
    expect(sentTo(broker)).toEqual(["prepare", "execute", "commit", "fetch", "close"]);
    expect((await on.execute("SELECT n FROM t", all)).pageApplied).toBe(false);
  });

  test("that come whole with the statement are committed with it and need no other request", async () => {
    const { broker, on } = await connected(() => counting(5, 7));
    expect(await on.rows("SELECT n FROM t")).toEqual(numbers(5));
    expect(sentTo(broker)).toEqual(["prepare", "execute", "close"]);
    const [prepare, execute] = broker.requests.filter(({ fn }) => fn === 2 || fn === 3);
    // Both are told that the server commits, and PREPARE that the rows outlive it.
    expect([prepare?.args[1]?.[0], prepare?.args[2]?.[0], execute?.args[6]?.[0]]).toEqual([8, 1, 1]);
  });

  test("have names that are told apart and the types of the server", async () => {
    const { on } = await connected(() => ({
      columns: [...NUMBER, ...NUMBER, { name: "s", type: TYPE.varchar, precision: 20 }],
      rows: [[1, 2, "x"]],
    }));
    const { columns } = (await on.execute("SELECT")).results[0] ?? { columns: [] };
    expect(new Set(columns.map(({ name }) => name)).size).toBe(3);
    expect(columns.map(({ type }) => type)).toEqual(["INTEGER", "INTEGER", "VARCHAR(20)"]);
  });

  test("are refused where there are more than the server stated, or none before the end", async () => {
    const malformed = { kind: "connection", message: new MalformedError().message };
    for (const [total, pageRows] of [
      [3, 5],
      [10, 5],
    ] as const) {
      // oxlint-disable-next-line no-await-in-loop -- each broker is its own.
      const { on } = await connected(() => ({ columns: NUMBER, rows: numbers(5), total, pageRows }));
      const reading = on.execute("SELECT n FROM t", { ...all, scope: "a" }).then(({ results }) => rowsOf(results[0]));
      // oxlint-disable-next-line no-await-in-loop -- each broker is its own.
      expect(await refusalOf(reading)).toMatchObject(malformed);
      // oxlint-disable-next-line no-await-in-loop -- each broker is its own.
      expect(await refusalOf(on.rows("SELECT 1", { scope: "a" }))).toMatchObject(malformed);
    }
  });

  test("that a statement changed are counted, and no others", async () => {
    const { on } = await connected((statement) => {
      const [verb] = statement.split(" ");
      return { type: { INSERT: 20, UPDATE: 22, DELETE: 23, MERGE: 57 }[verb as string] ?? 4, total: 3 };
    });
    const count = async (statement: string) => (await on.execute(statement)).results[0]?.rowCount;
    for (const verb of ["INSERT", "UPDATE", "DELETE", "MERGE"]) {
      // oxlint-disable-next-line no-await-in-loop -- one statement follows another.
      expect([verb, await count(`${verb} t`)]).toEqual([verb, 3]);
    }
    expect(await count("CREATE TABLE t (a INT)")).toBeUndefined();
  });

  test("say where the text went on behind the statement that ran", async () => {
    const { on } = await connected(() => ({ type: 4, more: true }));
    const { warnings } = await on.execute("CREATE FUNCTION f() RETURN INT AS BEGIN RETURN 1; END; SELECT 1");
    expect(warnings).toMatchObject([
      { message: "The text goes on after the statement that ran. Only that first statement was run." },
    ]);
  });
});

describe("large objects", () => {
  const LOB = { name: `doc ${PASSWORD}`, type: TYPE.clob };
  /** A result with `cells`, each of whose large objects the broker serves from `content`. */
  function holding(
    cells: readonly (readonly (Buffer | null | number)[])[],
    content: Buffer,
    columns: readonly WireColumn[] = [LOB],
  ) {
    return connected(() => ({ columns, rows: cells }), {
      intercept({ fn, args }) {
        if (fn !== 37) return undefined;
        const from = Number(args[1]?.readBigInt64BE());
        const piece = content.subarray(from, from + (args[2]?.readInt32BE() ?? 0));
        return Buffer.concat([int(piece.length), piece]);
      },
    });
  }

  test("are read whole, in pieces of 1 MiB, as text and as bytes", async () => {
    const text = "é".repeat(1_200_000);
    const bytes = Buffer.from(text);
    const { broker, on } = await holding([[locatorOf(TYPE.clob, bytes.length)], [null]], bytes);
    expect((await on.rows("SELECT doc FROM t")).map(([value]) => value === text || value)).toEqual([true, null]);
    expect(sentTo(broker).filter((each) => each === "lob")).toHaveLength(3);
    const binary = await holding([[locatorOf(TYPE.blob, 3)]], Buffer.of(0, 0xab, 255), [
      { name: "b", type: TYPE.blob },
    ]);
    expect(await binary.on.rows("SELECT b FROM t")).toEqual([[String.raw`\x00abff`]]);
  });

  test("of more than Studio reads are refused by the size they state, before one is asked for", async () => {
    const over = 16 * 1024 * 1024 + 1;
    const { broker, on } = await holding([[locatorOf(TYPE.clob, over)]], Buffer.alloc(0));
    const { message } = await refusalOf(on.rows("SELECT doc FROM t"));
    expect(message).toContain("holds a value of 16.1 MiB, more than Studio reads.");
    expect(message).toContain("SUBSTRING(CLOB_TO_CHAR(...))");
    expect(message).not.toContain(PASSWORD);
    const half = locatorOf(TYPE.clob, over - 1);
    const row = await holding([[half, half]], Buffer.alloc(0), [LOB, LOB]);
    expect((await refusalOf(row.on.rows("SELECT doc, doc FROM t"))).message).toStartWith(
      "The large values of one row, up to column ",
    );
    expect([...sentTo(broker), ...sentTo(row.broker)]).not.toContain("lob");
  });

  test("that end before their stated length, or answer more than was asked for, are refused", async () => {
    const short = await holding([[locatorOf(TYPE.clob, 100)]], Buffer.alloc(10));
    expect((await refusalOf(short.on.rows("SELECT doc FROM t"))).message).toBe(
      "A large object of this row ended before the length the server stated for it.",
    );
    const long = await connected(() => ({ columns: [LOB], rows: [[locatorOf(TYPE.clob, 1)]] }), {
      intercept: ({ fn }) => (fn === 37 ? Buffer.concat([int(2), Buffer.alloc(2)]) : undefined),
    });
    expect((await refusalOf(long.on.rows("SELECT doc FROM t"))).kind).toBe("connection");
  });

  test("of one row are answered alone, once Studio was told their size", async () => {
    const size = 1024 * 1024;
    const cells = [size, 10, 10].map((bytes) => [locatorOf(TYPE.clob, bytes)]);
    const { on } = await holding(cells, Buffer.alloc(size, "x"));
    const [source] = (await on.execute("SELECT doc FROM t")).results;
    const told: unknown[] = [];
    const wanting = { maxRows: 100, maxBytes: 8 * size, measure: () => 1, readsNextRowBytes: true };
    for (;;) {
      // oxlint-disable-next-line no-await-in-loop -- one pull follows another.
      const { rows, done, nextRowBytes } = (await source?.next(wanting as never)) ?? { rows: [], done: true };
      told.push([rows.length, nextRowBytes]);
      if (done) break;
    }
    await source?.close();
    expect(told[0]).toEqual([0, size]);
    expect(told.slice(1).reduce((sum: number, each) => sum + ((each as number[])[0] ?? 0), 0)).toBe(3);
  });
});

test("a row of 1 MiB is answered once Studio was told its size", async () => {
  const wide = "x".repeat(1024 * 1024);
  const { on } = await connected(() => ({
    columns: [{ name: "a", type: TYPE.varchar }],
    rows: [[wide], ["y"]],
    pageRows: 1,
  }));
  const [source] = (await on.execute("SELECT a FROM t")).results;
  const pull = () => source?.next({ maxRows: 10, maxBytes: 9_000_000, measure: () => 1, readsNextRowBytes: true });
  const told = await pull();
  expect([told?.rows.length, told?.done, (told?.nextRowBytes ?? 0) > wide.length]).toEqual([0, false, true]);
  expect((await pull())?.rows).toEqual([[wide]]);
  expect(await pull()).toEqual({ rows: [["y"]], done: true });
  await source?.close();
});

test("a row with more than 250,000 elements shows its collection as text, and the end says in which column", async () => {
  const many = collectionOf(
    TYPE.integer,
    Array.from({ length: 250_001 }, () => null),
  );
  const columns = [{ name: "tags", type: TYPE.integer, collection: COLLECTION.set }];
  const { on } = await connected(() => ({ columns, rows: [[many]] }));
  const [source] = (await on.execute("SELECT tags FROM t")).results;
  const { rows } = (await source?.next({ maxRows: 10, maxBytes: 9_000_000, measure: () => 1 })) ?? {};
  expect(JSON.parse(String(rows?.[0]?.[0]))).toHaveLength(250_001);
  expect(JSON.stringify(await source?.close())).toContain('in column \\"tags\\"');
});

describe("what goes wrong", () => {
  test("in a statement leaves the connection of its scope for the next one", async () => {
    const { broker, on } = await connected((statement) =>
      statement === "SELECT BAD"
        ? { prepareError: { code: -493, message: "Syntax: In line 1, column 8 unexpected 'BAD'" } }
        : statement === "INSERT TWICE"
          ? { type: 20, error: { code: -670, message: "unique constraint" } }
          : {},
    );
    expect(await refusalOf(on.execute("SELECT BAD", { scope: "a" }))).toMatchObject({
      kind: "query",
      engineCode: "-493",
      position: 8,
    });
    expect(await refusalOf(on.execute("INSERT TWICE", { scope: "a" }))).toMatchObject({ engineCode: "-670" });
    expect(await on.rows("SELECT 1", { scope: "a" })).toEqual([[1]]);
    expect(broker.connections.made).toBe(2);
    expect(sentTo(broker)).toEqual(["prepare", "prepare", "execute", "close", "prepare", "execute", "close"]);
  });

  test("with the connection while a statement runs is told, and the statement is not sent again", async () => {
    for (const [lostAt, message] of [
      [3, LOST_WHILE_RUNNING],
      [1, COMMIT_UNANSWERED],
    ] as const) {
      // oxlint-disable-next-line no-await-in-loop -- each broker is its own.
      const { broker, on } = await connected(() => ({ ...counting(5, 2), type: 24 }), {
        intercept: ({ fn }) => (fn === lostAt ? "close" : undefined),
      });
      // oxlint-disable-next-line no-await-in-loop -- each broker is its own.
      expect(await refusalOf(on.execute("UPDATE t", { scope: "a" }))).toMatchObject({ kind: "connection", message });
      // The one behind it is held back once, since nobody knows what became of the first.
      // oxlint-disable-next-line no-await-in-loop -- each broker is its own.
      expect((await refusalOf(on.execute("UPDATE u", { scope: "a" }))).outcome).toBe("not-sent");
      expect(broker.statements()).toEqual(["UPDATE t"]);
    }
  });

  describe("with the connection before a statement ran", () => {
    /** A broker whose first `ends` connections for statements end at a request for `lost`, and `on` behind `before`. */
    async function losing(lost: string, { ends = 1, before = [] as readonly string[] } = {}) {
      const { broker, on } = await connected((statement) => (statement.startsWith("INSERT") ? { type: 20 } : {}), {
        intercept: ({ fn, text }, session) => (fn === 2 && text === lost && session <= 1 + ends ? "close" : undefined),
      });
      for (const statement of before) {
        // oxlint-disable-next-line no-await-in-loop -- one statement follows another.
        await on.rows(statement, { scope: "a" });
      }
      return { broker, on };
    }
    const runs = (broker: Broker): number => broker.requests.filter(({ fn }) => fn === 3).length;
    const HELD =
      "The server closed the connection of this run: its session variables, its settings, its open results and the number LAST_INSERT_ID answers are gone. Run the statement again to go on without them. This statement did not run.";

    const READS = ["SELECT 0", "SELECT 'a:b' FROM t -- c:d", "SHOW TABLES", "DESC t", "WITH q AS (SELECT 1) SELECT 2"];

    test("runs it once on a new one where nothing of its scope was held", async () => {
      for (const request of [{ scope: "a" }, {}]) {
        // oxlint-disable-next-line no-await-in-loop -- each broker is its own.
        const { broker, on } = await losing("INSERT 1", { before: request.scope === undefined ? [] : READS });
        const already = runs(broker);
        // oxlint-disable-next-line no-await-in-loop -- each broker is its own.
        await on.execute("INSERT 1", request);
        expect(broker.statements().filter((each) => each === "INSERT 1")).toHaveLength(2);
        expect(runs(broker) - already).toBe(1);
        // oxlint-disable-next-line no-await-in-loop -- each broker is its own.
        await on.execute("INSERT 2", request);
        if (request.scope !== undefined) expect(broker.connections.made).toBe(3);
      }
    });

    test("runs it once on a new one where the first was lost behind the answer to its text", async () => {
      let refuses = false;
      const { broker, on } = await connected(() => (refuses ? { prepareError: { code: -493, message: "no" } } : {}));
      const original = Session.prototype.prepare;
      let ends = 1;
      let second = false;
      const prepare = spyOn(Session.prototype, "prepare").mockImplementation(async function (this: Session, ...given) {
        const prepared = await original.apply(this, given);
        if (ends-- > 0) {
          this.close();
          refuses = second;
        }
        return prepared;
      });
      try {
        await on.rows("SELECT 1", { scope: "a" });
        expect(broker.statements()).toEqual(["SELECT 1", "SELECT 1"]);
        expect(runs(broker)).toBe(1);
        // What the lost connection held is not closed on the new one.
        [ends, second] = [1, true];
        broker.requests.length = 0;
        expect((await refusalOf(on.execute("INSERT 2", { scope: "a" }))).message).toBe("no");
        expect(sentTo(broker)).toEqual(["prepare", "prepare"]);
      } finally {
        prepare.mockRestore();
      }
    });

    test("is told where the second one is lost too, and a third is not opened", async () => {
      const { broker, on } = await losing("INSERT 1", { ends: 9 });
      expect(await refusalOf(on.execute("INSERT 1", {}))).toMatchObject({
        kind: "refused-before-send",
        outcome: "not-sent",
        message: "The server closed the connection before it ran this statement, so the statement did not run.",
      });
      expect((await refusalOf(on.execute("INSERT 1", { scope: "a" }))).outcome).toBe("not-sent");
      expect(broker.connections.made).toBe(5);
      expect(runs(broker)).toBe(0);
    });

    test("is told where a setting, a session variable, a label or a prepared statement went with it", async () => {
      for (const before of [
        "SET @v = 1",
        "SELECT @v := 1",
        "SELECT 1 INTO :v FROM t",
        "SELECT 1 TO :v FROM t",
        "SELECT a FROM t WHERE a = :v",
        "PREPARE s FROM 'x'",
        "EXECUTE s",
        "SET TRACE ON",
      ]) {
        // oxlint-disable-next-line no-await-in-loop -- each broker is its own.
        const { broker, on } = await losing("INSERT 1", { before: [before] });
        // oxlint-disable-next-line no-await-in-loop -- each broker is its own.
        expect(await refusalOf(on.execute("INSERT 1", { scope: "a" }))).toMatchObject({
          kind: "refused-before-send",
          outcome: "not-sent",
          message: HELD,
        });
        expect(runs(broker)).toBe(1);
        // oxlint-disable-next-line no-await-in-loop -- each broker is its own.
        await on.execute("INSERT 2", { scope: "a" });
      }
    });

    test("is told where a statement before it may have inserted a row, whose number a later one may ask for", async () => {
      for (const before of [
        "INSERT 0",
        "REPLACE INTO t VALUES (1)",
        "MERGE INTO t USING s ON (1 = 1)",
        "UPDATE t SET a = 1",
        "DELETE FROM t",
        "CREATE TABLE c AS SELECT 1",
        "SELECT adds(1)",
        "CALL adds(1)",
      ]) {
        // oxlint-disable-next-line no-await-in-loop -- each broker is its own.
        const { broker, on } = await losing("SELECT 1", { before: [before, "SELECT 0"] });
        // oxlint-disable-next-line no-await-in-loop -- each broker is its own.
        expect((await refusalOf(on.execute("SELECT 1", { scope: "a" }))).message).toBe(HELD);
        expect(broker.statements()).toEqual([before, "SELECT 0", "SELECT 1"]);
      }
    });

    test("says that it did not run where no new one opens, and why, and a stop stays a stop", async () => {
      for (const [over, kind] of [
        ["refused", "refused-before-send"],
        ["cancelled", "cancelled"],
      ] as const) {
        // oxlint-disable-next-line no-await-in-loop -- each broker is its own.
        const { broker, on } = await losing("INSERT 1", { before: ["SELECT 0"] });
        const opening = spyOn(Session, "open").mockImplementation(async () => {
          if (over === "cancelled") void on.cancel("r");
          throw connectionError("No route.");
        });
        try {
          // oxlint-disable-next-line no-await-in-loop -- each broker is its own.
          const refused = await refusalOf(on.execute("INSERT 1", { scope: "a", runId: "r" }));
          expect(refused.kind).toBe(kind);
          if (over === "refused") {
            expect(refused).toMatchObject({
              outcome: "not-sent",
              message:
                "The server closed the connection before it ran this statement, so the statement did not run. No new connection took its place: No route.",
            });
          }
          expect(runs(broker)).toBe(1);
        } finally {
          opening.mockRestore();
        }
      }
    });

    test("is told where it asks for what the statement before it did", async () => {
      for (const asks of ["SELECT LAST_INSERT_ID()", "SELECT row_count()"]) {
        // oxlint-disable-next-line no-await-in-loop -- each broker is its own.
        const { on } = await losing(asks, { before: ["SELECT 0"] });
        // oxlint-disable-next-line no-await-in-loop -- each broker is its own.
        expect((await refusalOf(on.execute(asks, { scope: "a" }))).message).toBe(HELD);
      }
    });

    test("is told where another result of its scope is open", async () => {
      const { broker, on } = await connected((statement) => (statement === "SELECT HELD" ? counting(10, 5) : {}), {
        intercept: ({ text }) => (text === "INSERT 1" ? "close" : undefined),
      });
      const held = await on.execute("SELECT HELD", { scope: "a" });
      expect((await refusalOf(on.execute("INSERT 1", { scope: "a" }))).message).toBe(HELD);
      expect((await refusalOf(rowsOf(held.results[0]))).kind).toBe("connection");
      expect(broker.statements()).toEqual(["SELECT HELD", "INSERT 1"]);
    });
  });

  test("where the connection of a scope was taken goes unseen, unless something of the scope went with it", async () => {
    const { broker, on } = await connected();
    await on.rows("SELECT 1", { scope: "a" });
    await broker.drop();
    expect(await on.rows("SELECT 2", { scope: "a" })).toEqual([[1]]);
    await on.rows("SET @a = 1", { scope: "a" });
    await broker.drop();
    expect(await refusalOf(on.execute("DELETE FROM t", { scope: "a" }))).toMatchObject({ outcome: "not-sent" });
    expect(await on.rows("SELECT 3", { scope: "a" })).toEqual([[1]]);
    expect(broker.statements()).toEqual(["SELECT 1", "SELECT 2", "SET @a = 1", "SELECT 3"]);
  });

  test("in a fetch closes what was open and keeps the connection", async () => {
    const { broker, on } = await connected(() => counting(10, 5), {
      intercept: ({ fn }) => (fn === 8 ? errorOf({ code: -447, message: "result set is closed" }) : undefined),
    });
    const { results } = await on.execute("SELECT n FROM t", { scope: "a" });
    expect((await refusalOf(rowsOf(results[0]))).kind).toBe("query");
    expect(sentTo(broker)).toEqual(["prepare", "execute", "commit", "fetch", "close"]);
  });

  test("with a text its encoding cannot write is told before anything is sent", async () => {
    const { broker, on } = await connected(undefined, {}, { connection: { textEncoding: "iso-8859-1" } });
    expect(await refusalOf(on.execute("SELECT '한'"))).toMatchObject({ kind: "refused-before-send" });
    expect(broker.connections.made).toBe(1);
  });
});

describe("a read-only connection", () => {
  test("refuses what does not only read before a connection is opened", async () => {
    const { broker, on } = await connected(undefined, {}, readOnly);
    expect(await refusalOf(on.execute("DELETE FROM t"))).toMatchObject({ kind: "refused-before-send" });
    expect(await refusalOf(on.execute("DELETE FROM t", { plan: true }))).toMatchObject({ kind: "refused-before-send" });
    await on.transaction({ action: "begin" });
    expect((await refusalOf(on.execute("DELETE FROM t", { transaction: true }))).kind).toBe("refused-before-send");
    expect(broker.statements()).toEqual([]);
  });

  test("runs nothing the server calls other than a query, whatever the text says", async () => {
    const { broker, on } = await connected(() => ({ type: 22 }), {}, readOnly);
    expect(await refusalOf(on.execute("SELECT 1 FROM t"))).toMatchObject({
      kind: "refused-before-send",
      message: "CUBRID says this statement does not only read, so it was not run: this connection is read-only.",
    });
    expect(sentTo(broker)).toEqual(["prepare", "close", "rollback"]);
  });

  test("commits nothing, and rolls back behind the last result that is open", async () => {
    const { broker, on } = await connected(() => counting(10, 5), {}, readOnly);
    const first = await on.execute("SELECT 1 FROM t", { scope: "a" });
    const second = await on.execute("SELECT 2 FROM t", { scope: "a" });
    expect(await rowsOf(first.results[0])).toEqual(numbers(10));
    expect(sentTo(broker)).not.toContain("rollback");
    expect(await rowsOf(second.results[0])).toEqual(numbers(10));
    expect(sentTo(broker).slice(-3)).toEqual(["fetch", "close", "rollback"]);
    expect(sentTo(broker)).not.toContain("commit");
    const flags = broker.requests.flatMap(({ fn, args }) =>
      fn === 2 ? [args[2]?.[0]] : fn === 3 ? [args[6]?.[0]] : [],
    );
    expect(flags).toEqual([0, 0, 0, 0]);
  });

  test("is one also by the policy of an agent alone, and tells an operator's from a user's", async () => {
    const { broker } = await connected();
    // Studio asks no statement of a run of an agent here, so the record is asked itself.
    const own = cubridProviderImpl();
    const { handle } = await own.open(openContext(broker.port, { policy: { readOnly: true } }));
    const request = { statement: "DELETE FROM t", page: { limit: 1, offset: 0 } };
    const refused = await refusalOf(own.console?.execute(handle, request, callContext()));
    await own.close(handle, callContext());
    expect(refused).toMatchObject({ kind: "refused-before-send" });
    expect(refused.message).toContain("agent execution profile");
    const seeded = await connected(undefined, {}, { ...readOnly, seedId: "s" });
    expect((await refusalOf(seeded.on.execute("DELETE FROM t"))).message).toContain("operator's seed file");
  });
});

describe("a stop", () => {
  const cancelled = { kind: "cancelled", message: "The statement was cancelled." };

  test("ends a statement by one signal and keeps its connection, in each order of an abort and a cancel", async () => {
    for (const order of ["cancel", "abort, cancel", "cancel, abort", "abort"]) {
      // oxlint-disable-next-line no-await-in-loop -- each broker is its own.
      const { broker, on } = await connected(slowly, { slowBy: 20 });
      const stop = new AbortController();
      const running = refusalOf(on.execute("SLOW", { runId: "r", scope: "a" }, { signal: stop.signal }));
      // oxlint-disable-next-line no-await-in-loop -- each broker is its own.
      await until(() => broker.requests.some(({ fn }) => fn === 3));
      let told: Promise<boolean> | undefined;
      for (const each of order.split(", ")) {
        if (each === "abort") stop.abort();
        else told = on.cancel("r");
      }
      // oxlint-disable-next-line no-await-in-loop -- each broker is its own.
      expect([order, await running]).toMatchObject([order, cancelled]);
      // oxlint-disable-next-line no-await-in-loop -- each broker is its own.
      expect((await told) ?? true).toBe(true);
      expect(broker.signals).toMatchObject([{ answered: 9_000, text: "SLOW" }]);
      // oxlint-disable-next-line no-await-in-loop -- each broker is its own.
      expect(await on.rows("SELECT 1", { scope: "a" })).toEqual([[1]]);
      expect(broker.signals).toHaveLength(1);
      expect(broker.statements()).toEqual(["SLOW", "SELECT 1"]);
      expect([...broker.signIns]).toHaveLength(2);
    }
  });

  test("ends what waits in PREPARE as well", async () => {
    const { broker, on } = await connected((statement) => (statement === "LOCKED" ? { preparesFor: 5_000 } : {}));
    const running = refusalOf(on.execute("LOCKED", { runId: "r", scope: "a" }));
    await until(() => broker.statements().includes("LOCKED"));
    expect(await on.cancel("r")).toBe(true);
    expect(await running).toMatchObject(cancelled);
    expect(sentTo(broker)).toEqual(["prepare"]);
    expect(await on.rows("SELECT 1", { scope: "a" })).toEqual([[1]]);
  });

  test("that comes too late reaches no statement behind it", async () => {
    const { broker, on } = await connected(
      (statement) => (statement === "SLOW" ? { runsFor: 130, type: 20, total: 1 } : { type: 20, total: 1 }),
      { signal: { reachesAfter: 60 } },
    );
    const running = on.execute("SLOW", { runId: "r", scope: "a" });
    await until(() => broker.requests.some(({ fn }) => fn === 3));
    void on.cancel("r");
    // It ran to its end and was committed, so its count is told and not that it was cancelled.
    expect((await running).results[0]?.rowCount).toBe(1);
    expect((await on.execute("INSERT", { scope: "a" })).results[0]?.rowCount).toBe(1);
    expect(sentTo(broker)).toContain("version");
    expect(broker.signals).toHaveLength(1);
  });

  test("tells the end of a call's time apart", async () => {
    const { broker, on } = await connected(slowly);
    const late: CallOptions = { signal: AbortSignal.timeout(20) };
    expect(await refusalOf(on.execute("SLOW", { scope: "a" }, late))).toMatchObject({
      kind: "timeout",
      message: "The server did not answer within the time of the call.",
    });
    expect(broker.signals).toHaveLength(1);
    expect(await on.rows("SELECT 1", { scope: "a" })).toEqual([[1]]);
  });

  test("gives the server the time of the call and a little more", async () => {
    const { broker, on } = await connected();
    await on.rows("SELECT 1");
    const given =
      broker.requests
        .find(({ fn }) => fn === 3)
        ?.args.at(-1)
        ?.readInt32BE() ?? 0;
    expect(given).toBeGreaterThan(19_000);
    expect(given).toBeLessThanOrEqual(20_200);
  });

  test("of a statement that only waits for its turn, or the end of its time, leaves the one that runs", async () => {
    const { broker, on } = await connected((statement) => (statement === "SLOW" ? { runsFor: 200 } : {}));
    const running = on.rows("SLOW", { scope: "a" });
    await until(() => broker.requests.some(({ fn }) => fn === 3));
    const waiting = refusalOf(on.execute("WAITS", { runId: "w", scope: "a" }));
    const late = refusalOf(on.execute("LATE", { scope: "a" }, { signal: AbortSignal.timeout(20) }));
    expect(await on.cancel("w")).toBe(true);
    expect([await waiting, await late]).toMatchObject([
      { kind: "cancelled", message: "The statement was cancelled before it was sent." },
      { kind: "timeout", message: expect.stringContaining("Nothing was sent.") as string },
    ]);
    expect(await running).toEqual([[1]]);
    expect(broker.signals).toEqual([]);
    expect(broker.statements()).toEqual(["SLOW"]);
  });

  test("of held rows closes them once another statement that runs is through, and signals nobody", async () => {
    const { broker, on } = await connected((statement) =>
      statement === "SLOW" ? { runsFor: 200 } : statement === "HELD" ? counting(10, 5) : {},
    );
    const held = await on.execute("HELD", { runId: "h", scope: "a" });
    const running = on.rows("SLOW", { scope: "a" });
    await until(() => broker.requests.filter(({ fn }) => fn === 3).length === 2);
    expect(await on.cancel("h")).toBe(true);
    expect(await running).toEqual([[1]]);
    expect(broker.signals).toEqual([]);
    expect((await refusalOf(rowsOf(held.results[0]))).kind).toBe("cancelled");
    expect(sentTo(broker)).not.toContain("fetch");
    expect(await on.cancel("h")).toBe(false);
  });

  test("closes only the connection of a server that does not hear it", async () => {
    const { broker, on } = await connected(() => counting(10, 5), {
      intercept: ({ fn }, session) => (fn === 6 && session === 2 ? "hold" : undefined),
    });
    const { results } = await on.execute("SELECT HELD", { scope: "a" });
    const started = performance.now();
    await results[0]?.close();
    expect(performance.now() - started).toBeWithin(1_900, 3_000);
    expect(await on.rows("SELECT NEXT", { scope: "a" })).toHaveLength(10);
    expect(broker.statements()).toEqual(["SELECT HELD", "SELECT NEXT"]);
  });

  test("or none leaves a commit behind the first page its own time, and then closes the connection", async () => {
    const original = globalThis.setTimeout;
    const shorter = spyOn(globalThis, "setTimeout").mockImplementation(((work: () => void, ms?: number) =>
      original(work, ms === COMMIT_TIMEOUT_MS ? 150 : ms)) as typeof setTimeout);
    try {
      for (const stops of [true, false]) {
        // oxlint-disable-next-line no-await-in-loop -- each broker is its own.
        const { broker, on } = await connected(() => counting(10, 5), {
          intercept: ({ fn, args }) => (fn === 1 && args[0]?.[0] === 1 ? "hold" : undefined),
        });
        const running = refusalOf(on.execute("SELECT HELD", { runId: "r", scope: "a" }));
        // oxlint-disable-next-line no-await-in-loop -- each broker is its own.
        await until(() => sentTo(broker).includes("commit"));
        const started = performance.now();
        const cancelling = stops ? on.cancel("r") : undefined;
        // oxlint-disable-next-line no-await-in-loop -- each broker is its own.
        expect(await running).toMatchObject({ kind: stops ? "cancelled" : "connection", message: COMMIT_UNANSWERED });
        expect(performance.now() - started).toBeWithin(100, 1_500);
        // oxlint-disable-next-line no-await-in-loop -- each broker is its own.
        if (stops) expect(await cancelling).toBe(true);
        // oxlint-disable-next-line no-await-in-loop -- each broker is its own.
        await until(() => broker.connections.open === 1);
        expect(broker.signals).toEqual([]);
        // oxlint-disable-next-line no-await-in-loop -- each broker is its own.
        await on.endScope("a");
        // oxlint-disable-next-line no-await-in-loop -- each broker is its own.
        await on.close();
        // oxlint-disable-next-line no-await-in-loop -- each broker is its own.
        await broker.idle();
        expect(performance.now() - started).toBeLessThan(2_000);
      }
    } finally {
      shorter.mockRestore();
    }
  });

  test("finds its statement by a name that only one has at a time", async () => {
    const { broker, on } = await connected(slowly);
    const running = refusalOf(on.execute("SLOW", { runId: "r" }));
    await until(() => broker.requests.some(({ fn }) => fn === 3));
    expect(await refusalOf(on.execute("SECOND", { runId: "r" }))).toMatchObject({
      kind: "refused-before-send",
      message: "A statement of this name is already running on this connection. Nothing was sent.",
    });
    expect(await on.cancel("r")).toBe(true);
    expect((await running).kind).toBe("cancelled");
    expect(await on.rows("THIRD", { runId: "r" })).toEqual([[1]]);
  });
});

test("a statement that is stopped as its connection comes is not sent, says so and gives the connection back", async () => {
  for (const [reason, kind, message] of [
    [undefined, "cancelled", "The statement was cancelled before it was sent."],
    [
      new DOMException("over", "TimeoutError"),
      "timeout",
      "The time of the call ended while it waited for a connection or for the statement before it. Nothing was sent.",
    ],
  ] as const) {
    const stop = new AbortController();
    let [asked, released] = [0, 0];
    const session = { openReads: 0, prepare: async () => (asked += 1) };
    const lease = {
      session,
      ending: "commit",
      ready() {},
      release: () => (released += 1),
    } as unknown as Lease;
    const context = { deadline: Date.now() + 1_000, signal: stop.signal, env: envReader([], () => undefined) };
    const statement = { statement: "SELECT 1", text: Buffer.from("SELECT 1"), page: { limit: 10, offset: 0 } };
    const answer = new Run(undefined, context, () => {}).execute(statement, async () => {
      stop.abort(reason);
      return lease;
    });
    // oxlint-disable-next-line no-await-in-loop -- one stop after the other.
    expect(await refusalOf(answer)).toMatchObject({ kind, message });
    expect([asked, released, session.openReads]).toEqual([0, 1, 0]);
  }
});
