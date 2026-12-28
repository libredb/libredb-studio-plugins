/**
 * The served record, every call made through the SDK's `serve` as Studio's host makes it, over the fake `mssql`
 * driver of tests/helpers/served.ts: the open under an editor's and the agent's policies, execute with its page, its
 * result sets, its parameters and its read-only mode, the cancel by run id, the transaction with the session state
 * each call answers, the tree, the source, health, the panels, the pool statistics and maintenance.
 */
import { beforeEach, describe, expect, test } from "bun:test";
import {
  BATCH_MAX_BYTES,
  checkPanelAnswer,
  encodedRowBytes,
  type ExecuteRequest,
  PAGE_MAX_BYTES,
} from "@libredb/provider-sdk/calls";
import {
  callContext,
  fake,
  openContext,
  opened,
  rejection,
  refusalOf,
  resetFake,
  resultsOf,
  served,
  statementsSent,
} from "../helpers/served";
import { AGENT_METADATA, AGENT_STATEMENTS, EDITOR, LEAST_PRIVILEGE } from "../helpers/served";

beforeEach(() => {
  resetFake();
});

const PAGE = { limit: 51, offset: 0 } as const;

describe("open", () => {
  test("an editor's open proves the server with SELECT 1 and names the engine user", async () => {
    const { answer } = await opened(EDITOR);
    expect(answer.engineUser).toBe("studio");
    expect(fake.sent.map((sent) => sent.sql)).toEqual(["SELECT 1 AS test"]);
  });

  test("an open handed no egress service dials nothing and is refused as configuration", async () => {
    const provider = served();
    const refused = refusalOf(await rejection(provider.open(openContext(EDITOR, {}, { socketEgress: undefined }))));
    expect(refused.kind).toBe("config");
    expect(fake.pools).toEqual([]);
  });

  test("the agent's statement session proves its principal at open, and a principal too broad is refused with its deny code", async () => {
    await opened(AGENT_STATEMENTS);
    expect(fake.sent.some((sent) => sent.sql.includes("IS_SRVROLEMEMBER('sysadmin')"))).toBe(true);

    resetFake();
    fake.principal = { ...LEAST_PRIVILEGE, db_datawriter: 1 };
    const refused = refusalOf(await rejection(served().open(openContext(AGENT_STATEMENTS))));
    expect(refused.kind).toBe("execution-profile");
    expect(refused.reasonCode).toBe("PROFILE_PRIVILEGES_TOO_BROAD");
    expect(refused.message).toContain("db_datawriter");
    // The failed open ended the pool it built.
    expect(fake.pools.map((pool) => pool.closed)).toEqual([1]);
  });

  test("the agent's metadata session proves its principal too, as the legacy provider did under the read-only profile", async () => {
    fake.principal = { ...LEAST_PRIVILEGE, showplan: 0 };
    const refused = refusalOf(await rejection(served().open(openContext(AGENT_METADATA))));
    expect(refused.kind).toBe("execution-profile");
    expect(refused.reasonCode).toBe("PROFILE_PRIVILEGES_TOO_NARROW");
  });
});

describe("execute", () => {
  test("the first page is a TOP at the head and the session says it applied it", async () => {
    const { provider, handle } = await opened();
    fake.answer = (sql) =>
      sql.startsWith("SELECT TOP 51")
        ? {
            sets: [
              {
                columns: [{ name: "id", declaration: "int" }, "name"],
                rows: [
                  [1, "a"],
                  [2, "b"],
                ],
              },
            ],
          }
        : { sets: [{ columns: [], rows: [] }] };
    const answer = await provider.console.execute(
      handle,
      { statement: "SELECT id, name FROM t", page: PAGE },
      callContext(),
    );
    expect(statementsSent().map((sent) => sent.sql)).toEqual(["SELECT TOP 51 id, name FROM t"]);
    expect(answer.pageApplied).toBe(true);
    const [result] = await resultsOf(answer);
    expect(result?.columns).toEqual([{ name: "id", type: "int" }, { name: "name" }]);
    expect(result?.rows).toEqual([
      { id: 1, name: "a" },
      { id: 2, name: "b" },
    ]);
    expect(result?.rowCount).toBe(2);
  });

  test("a page past the first is OFFSET and FETCH, ordered by nothing where the statement orders by nothing", async () => {
    const { provider, handle } = await opened();
    const answer = await provider.console.execute(
      handle,
      { statement: "SELECT id FROM t", page: { limit: 51, offset: 50 } },
      callContext(),
    );
    expect(statementsSent().map((sent) => sent.sql)).toEqual([
      "SELECT id FROM t ORDER BY (SELECT NULL) OFFSET 50 ROWS FETCH NEXT 51 ROWS ONLY",
    ]);
    expect(answer.pageApplied).toBe(true);
  });

  test("a statement the session cannot page runs as written, the page not applied, and an offset on it is refused before it is sent", async () => {
    const { provider, handle } = await opened();
    const answer = await provider.console.execute(handle, { statement: "EXEC sp_who", page: PAGE }, callContext());
    expect(answer.pageApplied).toBe(false);
    expect(statementsSent().map((sent) => sent.sql)).toEqual(["EXEC sp_who"]);

    const refused = refusalOf(
      await rejection(
        provider.console.execute(handle, { statement: "EXEC sp_who", page: { limit: 51, offset: 50 } }, callContext()),
      ),
    );
    expect(refused.kind).toBe("offset-unsupported");
    expect(statementsSent()).toHaveLength(1);
  });

  test("an every-row page sends the statement as written", async () => {
    const { provider, handle } = await opened();
    const answer = await provider.console.execute(
      handle,
      { statement: "SELECT id FROM t", page: { unlimited: true } },
      callContext(),
    );
    expect(answer.pageApplied).toBe(false);
    expect(statementsSent().map((sent) => sent.sql)).toEqual(["SELECT id FROM t"]);
  });

  test("a batch of several result sets answers each, in the engine's order", async () => {
    const { provider, handle } = await opened();
    fake.answer = () => ({
      sets: [
        { columns: ["a"], rows: [[1]] },
        { columns: ["b"], rows: [[2], [3]] },
      ],
    });
    const answer = await provider.console.execute(handle, { statement: "EXEC two_sets", page: PAGE }, callContext());
    const results = await resultsOf(answer);
    expect(results.map((result) => result.rows)).toEqual([[{ a: 1 }], [{ b: 2 }, { b: 3 }]]);
    expect(results.map((result) => result.rowCount)).toEqual([1, undefined]);
  });

  test("bound parameters reach the driver as @p1, @p2", async () => {
    const { provider, handle } = await opened();
    await provider.console.execute(
      handle,
      { statement: "UPDATE t SET name = @p1 WHERE id = @p2", params: ["x", 7], page: PAGE },
      callContext(),
    );
    expect(statementsSent().map((sent) => sent.inputs)).toEqual([{ p1: "x", p2: 7 }]);
  });

  test("a driver failure reaches the host as its kind, in the engine's words", async () => {
    const { provider, handle } = await opened();
    fake.answer = () => ({ fails: Object.assign(new Error("Invalid object name 'nope'."), { number: 208 }) });
    const refused = refusalOf(
      await rejection(provider.console.execute(handle, { statement: "SELECT * FROM nope", page: PAGE }, callContext())),
    );
    expect(refused.message).toBe("Invalid object name 'nope'.");
    expect(typeof refused.kind).toBe("string");
  });
});

describe("a result too large to be held whole", () => {
  /** 400 KiB of text in each row, so one row fills the queue. */
  const body = "x".repeat(200 * 1024);
  const large = (rows: number) => ({
    columns: ["n", { name: "at", declaration: "date" }, "body"],
    rows: Array.from({ length: rows }, (_, n) => [n + 1, new Date(Date.UTC(2026, 11, 28)), body]),
  });
  const small = { columns: ["b"], rows: [[1]] };
  const LIMIT = { maxRows: 1, maxBytes: BATCH_MAX_BYTES, measure: encodedRowBytes };
  const execute = async (request: Partial<ExecuteRequest> = {}) => {
    const session = await opened();
    const answer = await session.provider.console.execute(
      session.handle,
      { statement: "SELECT * FROM big", page: { unlimited: true }, ...request },
      callContext(),
    );
    return { ...session, answer, source: answer.results[0]! };
  };

  test("is answered while it is read, and its close says the count the batch ended with", async () => {
    fake.answer = () => ({ sets: [large(3)], rowsAffected: [3] });

    const { answer, source } = await execute();

    expect([answer.results.length, source.runsWhole, source.rowCount]).toEqual([1, true, undefined]);
    expect(source.columns.map((column) => column.name)).toEqual(["n", "at", "body"]);
    expect(await source.next(LIMIT)).toEqual({ rows: [[1, "2026-12-28", body]], done: false });
    expect(await source.close()).toEqual({ rowCount: 3 });
  });

  test("answers every row in order, the last one as the last", async () => {
    fake.answer = () => ({ sets: [large(3)] });

    const { source } = await execute();
    const seen: unknown[] = [];
    for (let done = false; !done;) {
      // oxlint-disable-next-line no-await-in-loop -- the batches come in turn.
      const batch = await source.next(LIMIT);
      seen.push(...batch.rows.map((row) => row[0]));
      done = batch.done;
    }

    expect(seen).toEqual([1, 2, 3]);
  });

  test("counts the results that came after it", async () => {
    fake.answer = () => ({ sets: [large(2), small, small], rowsAffected: [2, 1, 1] });

    const { source } = await execute();

    expect(await source.close()).toEqual({ rowCount: 2, laterResults: 2 });
  });

  test("a small first result before a large one is answered, and the large one is counted", async () => {
    fake.answer = () => ({ sets: [small, large(2)], rowsAffected: [1, 2] });

    const { answer, source } = await execute();

    expect(answer.results.length).toBe(1);
    expect(await source.next(LIMIT)).toEqual({ rows: [[1]], done: true });
    expect(await source.close()).toEqual({ rowCount: 1, laterResults: 1 });
  });

  test("a failure behind its rows is the pull's, in the engine's words, and not the close's again", async () => {
    fake.answer = () => ({ sets: [large(1)], failsAfter: new Error("Divide by zero error encountered.") });

    const { source } = await execute();
    await source.next(LIMIT);
    const refused = refusalOf(await rejection(source.next(LIMIT)));

    expect([refused.kind, refused.message]).toEqual(["database", "Divide by zero error encountered."]);
    expect(await source.close()).toEqual({});
  });

  test("a failure behind its rows is the close's where no pull met it", async () => {
    fake.answer = () => ({ sets: [large(1)], failsAfter: new Error("Divide by zero error encountered.") });

    const { source } = await execute();
    const refused = refusalOf(await rejection(source.close() as Promise<unknown>));

    expect([refused.kind, refused.message]).toEqual(["database", "Divide by zero error encountered."]);
  });

  test("a cancel reaches it by its run id while its rows wait, and not once it ended", async () => {
    fake.answer = () => ({ sets: [large(3)] });

    const { provider, handle, source } = await execute({ runId: "run-1" });
    const cancel = () => provider.console.cancel?.(handle, { runId: "run-1" }, callContext());

    expect(await cancel()).toEqual({ cancelled: true });
    const refused = refusalOf(await rejection(source.next(LIMIT)));
    expect([refused.kind, refused.message]).toEqual(["cancelled", "Query was cancelled"]);
    expect(await cancel()).toEqual({ cancelled: false });
  });

  test("a statement of the transaction says the session state as it closes", async () => {
    fake.answer = () => ({ sets: [large(2)], rowsAffected: [2] });
    const { provider, handle } = await opened();
    await provider.console.transaction?.(handle, { action: "begin" }, callContext());

    const answer = await provider.console.execute(
      handle,
      { statement: "SELECT * FROM big", page: { unlimited: true }, transaction: true },
      callContext(),
    );

    expect(await answer.results[0]!.close()).toEqual({ rowCount: 2, sessionState: answer.sessionState! });
  });

  /** A transaction with a statement in it whose large result still waits for a reader. */
  const waiting = async (answered: { readonly endsTransaction?: boolean; readonly bytes?: number } = {}) => {
    fake.answer = () => ({ sets: [large(3)], ...answered });
    const { provider, handle } = await opened();
    await provider.console.transaction?.(handle, { action: "begin" }, callContext());
    const request = { statement: "SELECT * FROM big", page: { unlimited: true }, transaction: true } as const;
    const answer = await provider.console.execute(handle, request, callContext());
    return { provider, handle, source: answer.results[0]!, transaction: fake.transactions.at(-1)! };
  };
  const turn = () => new Promise((resolve) => setImmediate(resolve));

  test.each(["commit", "rollback"] as const)("a %s waits for it, and is refused a second time", async (action) => {
    const { provider, handle, source, transaction } = await waiting();

    const [first, second] = [0, 1].map(() => provider.console.transaction!(handle, { action }, callContext()));
    const refused = rejection(second);
    await turn();
    expect(transaction.events).toEqual(["begin"]);
    await source.close();

    expect((await first)?.sessionState).toBe("not-in-transaction");
    expect(refusalOf(await refused).message).toBe("No active transaction");
    expect(transaction.events).toEqual(["begin", action]);
  });

  test("the end of the session cancels it, and rolls its transaction back after that", async () => {
    const { provider, handle, source, transaction } = await waiting();

    await provider.close(handle, callContext());

    expect(transaction.events).toEqual(["begin", "rollback"]);
    expect(refusalOf(await rejection(source.next(LIMIT))).kind).toBe("cancelled");
  });

  test("a commit that waits for it is refused where the session ends, which commits no half of the batch", async () => {
    const { provider, handle, transaction } = await waiting();

    const commit = provider.console.transaction!(handle, { action: "commit" }, callContext());
    const refused = rejection(commit);
    await provider.close(handle, callContext());

    expect(refusalOf(await refused).message).toBe("No active transaction");
    expect(transaction.events).toEqual(["begin", "rollback"]);
  });

  test("its connection goes back to the pool only after it, where the batch ended the transaction itself", async () => {
    const { source, transaction } = await waiting({ endsTransaction: true, bytes: 5 * 1_048_576 });
    const { connection } = transaction.lent!;
    const pool = fake.pools.at(-1)!;
    const before = pool.released.length;

    await turn();
    await turn();
    // Nor is it closed before that, though the batch read a lot on it.
    expect([pool.released.length, connection.closed]).toEqual([before, false]);
    await source.close();

    expect(pool.released.slice(before)).toEqual([connection]);
    expect(connection.closed).toBe(true);
  });

  test("a value no page can hold is refused as its row is reached, and the rows before it are answered", async () => {
    const values = [
      "x".repeat(PAGE_MAX_BYTES),
      // Under the length of a page, and over it in bytes.
      "\u20ac".repeat(Math.ceil(PAGE_MAX_BYTES / 3)),
      Buffer.alloc(PAGE_MAX_BYTES),
    ];
    for (const value of values) {
      fake.answer = () => ({
        sets: [
          {
            columns: ["n", "v"],
            rows: [
              [1, body.repeat(2)],
              [2, "small"],
              [3, value],
              [4, "small"],
            ],
          },
        ],
      });
      // oxlint-disable-next-line no-await-in-loop -- one session at a time over the one fake driver.
      const { source } = await execute();
      const seen: unknown[] = [];
      const read = async () => {
        for (let done = false; !done;) {
          // oxlint-disable-next-line no-await-in-loop -- the batches come in turn.
          const batch = await source.next(LIMIT);
          seen.push(...batch.rows.map((row) => row[0]));
          done = batch.done;
        }
      };
      // oxlint-disable-next-line no-await-in-loop -- as above.
      const refused = refusalOf(await rejection(read()));

      expect(seen).toEqual([1, 2]);
      expect([refused.kind, refused.message]).toEqual([
        "query",
        "A value of the column v is 32 MiB or larger, which no page can show. Read a part of it with SUBSTRING(), or its size with DATALENGTH().",
      ]);
      // oxlint-disable-next-line no-await-in-loop -- as above.
      expect(await source.close()).toEqual({ rowCount: 4 });
    }
  });

  test("a value a page can hold is answered", async () => {
    const value = "x".repeat(PAGE_MAX_BYTES - 1);
    fake.answer = () => ({ sets: [{ columns: ["v"], rows: [[value]] }] });

    const { source } = await execute();

    expect((await source.next(LIMIT)).rows).toEqual([[value]]);
  });
});

describe("the connection of a statement that read a lot", () => {
  type Session = Awaited<ReturnType<typeof opened>>;
  /** The connection `statement` ran on, which the server answers with `mib` MiB. */
  const ranOn = async (
    { provider, handle }: Session,
    statement: string,
    mib = 0,
    request: Partial<ExecuteRequest> = {},
  ) => {
    fake.answer = () => ({ sets: [{ columns: ["n"], rows: [[1]] }], bytes: mib * 1_048_576 });
    await provider.console.execute(handle, { statement, page: PAGE, ...request }, callContext());
    return fake.sent.at(-1)!.connection;
  };

  test("is closed after it, and the next statement runs on another", async () => {
    const session = await opened();

    const first = await ranOn(session, "SELECT * FROM t", 3);
    expect(await ranOn(session, "SELECT * FROM t", 3)).toBe(first);
    const { released } = fake.pools.at(-1)!;
    const before = released.length;
    expect(await ranOn(session, "SELECT * FROM big", 5)).toBe(first);
    expect(first.closed).toBe(true);
    // The pool counts what it lent until it has it back, so it is handed the closed one as well.
    expect(released.slice(before)).toEqual([first]);
    expect(await ranOn(session, "SELECT * FROM t")).not.toBe(first);
  });

  test("is lent with the pool's settings, which the driver reads the answer by", async () => {
    await ranOn(await opened(), "SELECT * FROM t");

    expect(fake.sent.at(-1)!.config).toBe(fake.pools.at(-1)!.config);
  });

  test("a pool that lends none fails the statement with its own words", async () => {
    const { provider, handle } = await opened();
    fake.lendsNone = new Error("operation timed out for an unknown reason");

    const refused = rejection(provider.console.execute(handle, { statement: "SELECT 1", page: PAGE }, callContext()));

    expect(refusalOf(await refused).message).toContain("operation timed out for an unknown reason");
  });

  test("is used again where a batch left a transaction open on it, until that ended", async () => {
    const session = await opened();

    const first = await ranOn(session, "BEGIN TRANSACTION");
    expect(await ranOn(session, "SELECT * FROM big", 5)).toBe(first);
    expect(await ranOn(session, "COMMIT")).toBe(first);
    expect(first.closed).toBe(true);
    expect(await ranOn(session, "SELECT * FROM t")).not.toBe(first);
  });

  test.each(["commit", "rollback"] as const)("is a transaction's own until its %s", async (action) => {
    const session = await opened();
    const { provider, handle } = session;
    await provider.console.transaction?.(handle, { action: "begin" }, callContext());

    const held = await ranOn(session, "SELECT * FROM big", 5, { transaction: true });
    expect(await ranOn(session, "SELECT * FROM t", 0, { transaction: true })).toBe(held);
    expect(held.closed).toBe(false);
    await provider.console.transaction?.(handle, { action }, callContext());

    expect(held.closed).toBe(true);
    expect(await ranOn(session, "SELECT * FROM t")).not.toBe(held);
  });

  test("is closed after an agent's read too", async () => {
    const { provider, handle } = await opened(AGENT_STATEMENTS);
    fake.answer = () => ({ sets: [{ columns: ["id"], rows: [[1]] }], bytes: 5 * 1_048_576 });
    const readOnly = { budget: { maxRows: 10, maxBytes: 10_000 } };

    await provider.console.execute(handle, { statement: "SELECT id FROM t", page: PAGE, readOnly }, callContext());

    expect(fake.sent.at(-1)!.connection.closed).toBe(true);
  });
});

describe("the agent's read-only execute", () => {
  test("a read is admitted by its plan, bounded by SET ROWCOUNT one past the budget, and answered on a rolled-back transaction", async () => {
    const { provider, handle } = await opened(AGENT_STATEMENTS);
    fake.answer = () => ({ sets: [{ columns: ["id"], rows: [[1], [2]] }] });
    const answer = await provider.console.execute(
      handle,
      { statement: "SELECT id FROM t", page: PAGE, readOnly: { budget: { maxRows: 10, maxBytes: 10_000 } } },
      callContext(),
    );
    const [result] = await resultsOf(answer);
    expect(result?.rows).toEqual([{ id: 1 }, { id: 2 }]);
    expect(answer.pageApplied).toBe(true);
    expect(fake.sent.map((sent) => sent.sql)).toContain("SET ROWCOUNT 11");
    expect(fake.transactions.at(-1)?.events).toEqual(["begin", "rollback"]);
  });

  test("a result past the row budget is refused, never cut", async () => {
    const { provider, handle } = await opened(AGENT_STATEMENTS);
    fake.answer = () => ({ sets: [{ columns: ["id"], rows: [[1], [2], [3]] }] });
    const refused = refusalOf(
      await rejection(
        provider.console.execute(
          handle,
          {
            statement: "SELECT id FROM t",
            page: { unlimited: true },
            readOnly: { budget: { maxRows: 2, maxBytes: 10_000 } },
          },
          callContext(),
        ),
      ),
    );
    expect(refused.kind).toBe("row-budget-refusal");
  });

  test("the estimate-plan mode answers the plan that admitted the statement, never running it", async () => {
    const { provider, handle } = await opened(AGENT_STATEMENTS);
    fake.answer = () => {
      throw new Error("the statement ran");
    };
    const answer = await provider.console.execute(
      handle,
      {
        statement: "SELECT id FROM t",
        page: { unlimited: true },
        readOnly: { budget: { maxRows: 10, maxBytes: 100_000 }, mode: "estimate-plan" },
      },
      callContext(),
    );
    const [result] = await resultsOf(answer);
    expect(result?.rows).toEqual([{ Parent: 0, Type: "SELECT", StmtId: 1, StmtText: "SELECT" }]);
  });

  test("a read that reaches past the server is refused before it is sent, and says so", async () => {
    const { provider, handle } = await opened(AGENT_STATEMENTS);
    const statement = "SELECT * FROM OPENQUERY(PARTNER, 'SELECT 1 AS x')";
    const thrown = await rejection(
      provider.console.execute(
        handle,
        { statement, page: { unlimited: true }, readOnly: { budget: { maxRows: 10, maxBytes: 10_000 } } },
        callContext(),
      ),
    );
    expect(refusalOf(thrown).kind).toBe("refused-before-send");
    expect(refusalOf(thrown).message).toContain("OPENQUERY");
    expect(fake.sent.map((sent) => sent.sql)).not.toContain(statement);
  });

  test("a FOR JSON read is refused as a serialised result", async () => {
    const { provider, handle } = await opened(AGENT_STATEMENTS);
    fake.plan = () => [{ Parent: 0, Type: "JSON SELECT", StmtId: 1 }];
    const refused = refusalOf(
      await rejection(
        provider.console.execute(
          handle,
          {
            statement: "SELECT id FROM t FOR JSON PATH",
            page: { unlimited: true },
            readOnly: { budget: { maxRows: 10, maxBytes: 10_000 } },
          },
          callContext(),
        ),
      ),
    );
    expect(refused.kind).toBe("serialised-result-refusal");
  });
});

describe("cancel", () => {
  test("a cancel by run id stops the running request, which answers as cancelled", async () => {
    const { provider, handle } = await opened();
    fake.answer = (sql) => (sql === "EXEC slow" ? "hold" : { sets: [{ columns: [], rows: [] }] });
    const running = rejection(
      provider.console.execute(handle, { statement: "EXEC slow", runId: "run-1", page: PAGE }, callContext()),
    );
    expect(await fake.held).toBe("EXEC slow");
    expect(await provider.console.cancel?.(handle, { runId: "run-1" }, callContext())).toEqual({ cancelled: true });
    expect(refusalOf(await running).kind).toBe("cancelled");
    expect(await provider.console.cancel?.(handle, { runId: "run-1" }, callContext())).toEqual({ cancelled: false });
  });
});

describe("transactions", () => {
  test("a begin, a statement inside it and a commit each answer the session state read after the call", async () => {
    const { provider, handle } = await opened();
    const transaction = provider.console.transaction;
    if (transaction === undefined) throw new Error("the transaction facet is not served");
    expect(await transaction(handle, { action: "state" }, callContext())).toEqual({
      sessionState: "not-in-transaction",
    });
    expect(await transaction(handle, { action: "begin" }, callContext())).toEqual({ sessionState: "in-transaction" });

    const answer = await provider.console.execute(
      handle,
      { statement: "UPDATE t SET a = @p1", params: [1], page: PAGE, transaction: true },
      callContext(),
    );
    expect(answer.sessionState).toBe("in-transaction");
    const [inside] = statementsSent();
    expect(inside?.transaction).toBe(fake.transactions[0]);

    expect(await transaction(handle, { action: "commit" }, callContext())).toEqual({
      sessionState: "not-in-transaction",
    });
    expect(fake.transactions[0]?.events).toEqual(["begin", "commit"]);
  });

  test("a rollback ends the transaction, and a commit with none open is refused in Studio's words", async () => {
    const { provider, handle } = await opened();
    const transaction = provider.console.transaction;
    if (transaction === undefined) throw new Error("the transaction facet is not served");
    await transaction(handle, { action: "begin" }, callContext());
    expect(await transaction(handle, { action: "rollback" }, callContext())).toEqual({
      sessionState: "not-in-transaction",
    });
    const refused = refusalOf(await rejection(transaction(handle, { action: "commit" }, callContext())));
    expect(refused).toMatchObject({ kind: "query", message: "No active transaction" });
  });

  test("close rolls back a transaction still open and ends the pool", async () => {
    const { provider, handle } = await opened();
    await provider.console.transaction?.(handle, { action: "begin" }, callContext());
    await provider.close(handle, callContext());
    expect(fake.transactions[0]?.events).toEqual(["begin", "rollback"]);
    expect(fake.pools[0]?.closed).toBe(1);
  });
});

describe("the tree and the source", () => {
  test("the containers are the databases, the counts and the listing come from the catalog, and a table is described", async () => {
    const { provider, handle } = await opened();
    const tree = provider.objects?.tree;
    if (tree === undefined) throw new Error("the tree is not served");
    fake.answer = (sql) => {
      if (sql.includes("FROM sys.databases d"))
        return { sets: [{ columns: ["name", "is_session_default"], rows: [["app", 1]] }] };
      if (sql.includes("GROUP BY kind")) return { sets: [{ columns: ["kind", "n"], rows: [["table", 2]] }] };
      if (sql.includes("SUM(p.rows) AS row_count"))
        return { sets: [{ columns: ["schema_name", "name", "row_count"], rows: [["dbo", "orders", 5]] }] };
      if (sql.includes("c.is_nullable, dc.definition AS default_definition"))
        return {
          sets: [
            {
              columns: ["name", "data_type", "base_type", "is_nullable", "default_definition"],
              rows: [["id", "int", "int", false, null]],
            },
          ],
        };
      return { sets: [{ columns: [], rows: [] }] };
    };
    expect(await tree(handle, { action: "containers" }, callContext())).toEqual({
      containers: [{ path: ["app"], name: "app", level: 0, isSessionDefault: true }],
    });
    const counted = (await tree(handle, { action: "count", container: ["app", "dbo"] }, callContext())) as {
      counts: Record<string, unknown>;
    };
    expect(counted.counts.table).toEqual({ count: 2 });
    const listed = (await tree(
      handle,
      { action: "list", container: ["app", "dbo"], kind: "table" },
      callContext(),
    )) as unknown as {
      objects: { path: string[]; name: string }[];
    };
    expect(listed.objects.map((object) => object.path)).toEqual([["app", "dbo", "orders"]]);
    const described = (await tree(
      handle,
      { action: "describe", path: ["app", "dbo", "orders"], kind: "table" },
      callContext(),
    )) as unknown as { detail: { columns: { name: string; type: string }[] } };
    // A column with no default leaves `defaultValue` out, which the value codec requires of an absent member.
    expect(described.detail.columns.map((column) => [column.name, column.type])).toEqual([["id", "int"]]);
    expect(described.detail.columns[0]).not.toHaveProperty("defaultValue");
  });

  test("a view's source is its module definition", async () => {
    const { provider, handle } = await opened();
    fake.answer = (sql) =>
      sql.includes("definition")
        ? {
            sets: [
              {
                columns: ["definition", "has_module", "is_encrypted"],
                rows: [["CREATE VIEW dbo.v AS SELECT 1 AS one", 1, 0]],
              },
            ],
          }
        : { sets: [{ columns: [], rows: [] }] };
    const document = await provider.objects?.source?.(
      handle,
      { path: ["app", "dbo", "v"], kind: "view" },
      callContext(),
    );
    expect(JSON.stringify(document)).toContain("CREATE VIEW dbo.v AS SELECT 1 AS one");
  });
});

describe("health, the panels, the pool and maintenance", () => {
  test("health answers without a fabricated connection count where the session DMV answered nothing", async () => {
    const { provider, handle } = await opened();
    const health = await provider.health(handle, callContext());
    expect(health).not.toHaveProperty("activeConnections");
    expect(health.slowQueries).toEqual([]);
  });

  test("every panel the manifest offers is answered under its own key, a figure the server did not answer left out rather than undefined", async () => {
    const { provider, handle } = await opened();
    const panel = provider.monitoring?.panel;
    if (panel === undefined) throw new Error("the panels are not served");
    // A session with no program, host, request or wait, and a table never analysed: each absent figure must cross the
    // value codec, which refuses an undefined member, and so must an overview whose uptime read answered nothing.
    fake.answer = (sql) => {
      if (sql.includes("AS application_name"))
        return {
          sets: [
            {
              columns: [
                "pid",
                "user",
                "database",
                "application_name",
                "client_addr",
                "state",
                "query",
                "query_start",
                "duration",
                "duration_ms",
                "wait_type",
                "last_wait_type",
                "is_blocked",
              ],
              rows: [[51, "sa", "app", null, null, "sleeping", "", null, "N/A", 0, null, null, 0]],
            },
          ],
        };
      if (sql.includes("AS last_stats_update"))
        return {
          sets: [
            {
              columns: [
                "schema_name",
                "table_name",
                "row_count",
                "total_size_bytes",
                "used_size_bytes",
                "table_size_bytes",
                "index_size_bytes",
                "last_stats_update",
              ],
              rows: [["dbo", "orders", 5, 8192, 8192, 8192, 0, null]],
            },
          ],
        };
      return { sets: [{ columns: [], rows: [] }] };
    };
    const requests = [
      { panel: "overview" },
      { panel: "performance" },
      { panel: "slowQueries", limit: 10 },
      { panel: "activeSessions", limit: 10 },
      { panel: "tables" },
      { panel: "indexes" },
      { panel: "storage" },
    ] as const;
    const answers = await Promise.all(requests.map((request) => panel(handle, request, callContext())));
    expect(answers.map((answer) => Object.keys(answer))).toEqual(requests.map((request) => [request.panel]));
    const sessions = (await panel(handle, { panel: "activeSessions", limit: 10 }, callContext())) as unknown as {
      activeSessions: Record<string, unknown>[];
    };
    expect(sessions.activeSessions.map((session) => [session.pid, session.activity])).toEqual([[51, "idle"]]);
    expect(sessions.activeSessions[0]).not.toHaveProperty("applicationName");
    const tables = (await panel(handle, { panel: "tables" }, callContext())) as unknown as {
      tables: Record<string, unknown>[];
    };
    expect(tables.tables.map((table) => table.tableName)).toEqual(["orders"]);
    expect(tables.tables[0]).not.toHaveProperty("lastAnalyze");
    const overview = (await panel(handle, { panel: "overview" }, callContext())) as unknown as {
      overview: Record<string, unknown>;
    };
    expect(overview.overview).not.toHaveProperty("startTime");
  });

  test("a session whose request started after the statement's GETDATE() answers a duration of 0, which the contract reads", async () => {
    const { provider, handle } = await opened();
    const panel = provider.monitoring?.panel;
    if (panel === undefined) throw new Error("the panels are not served");
    // GETDATE() is read once as the statement starts, so another session's request that starts while the panel's
    // statement runs, the dashboard's other panels among them, answers a negative DATEDIFF: 1.3 drew it, and the
    // contract reads a duration as a measure, finite and not negative.
    fake.answer = (sql) =>
      sql.includes("AS application_name")
        ? {
            sets: [
              {
                columns: ["pid", "user", "database", "state", "query", "duration", "duration_ms", "is_blocked"],
                rows: [
                  [52, "sa", "app", "running", "SELECT 1", "-1s", -3, 0],
                  [51, "sa", "app", "sleeping", "", "N/A", 0, 0],
                ],
              },
            ],
          }
        : { sets: [{ columns: [], rows: [] }] };
    const request = { panel: "activeSessions", limit: 50 } as const;
    const answer = await panel(handle, request, callContext());
    expect(checkPanelAnswer(request, answer).kind).toBe("read");
    const sessions = (answer as unknown as { activeSessions: Record<string, unknown>[] }).activeSessions;
    expect(sessions.map((session) => [session.pid, session.durationMs, session.duration])).toEqual([
      [52, 0, "0s"],
      [51, 0, "N/A"],
    ]);
  });

  test("the pool statistics are the pool's own counts", async () => {
    const { provider, handle } = await opened();
    expect(await provider.monitoring?.poolStats?.(handle, callContext())).toEqual({
      total: 4,
      idle: 3,
      active: 1,
      waiting: 1,
    });
  });

  test("a maintenance run sends the operation's statement on the named table and answers the legacy sentence", async () => {
    const { provider, handle } = await opened();
    const answer = await provider.maintenance?.run?.(
      handle,
      { operation: "analyze", target: "orders", container: "dbo" },
      callContext(),
    );
    expect(statementsSent().map((sent) => sent.sql)).toEqual(["UPDATE STATISTICS [dbo].[orders]"]);
    expect(answer).toMatchObject({ success: true, message: "ANALYZE completed successfully" });
  });
});
