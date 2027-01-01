/** A run from the text to its last row: pages, what an answer says of itself, cancels and the time of a call. */
import { afterEach, describe, expect, test } from "bun:test";
import { type RunSession, runStatement } from "../../src/execute";
import { selected, SPARQL_JSON, text, typed } from "../helpers/answers";
import { type FakeEndpoint, fakeEndpoint, type Handler, json, triples } from "../helpers/fake-endpoint";
import { callOf, pageOf, sessionOf } from "../helpers/session";

const open: { endpoint: FakeEndpoint; session: RunSession }[] = [];
afterEach(async () => {
  await Promise.all(
    open.splice(0).map(({ endpoint, session }) => {
      session.client.close();
      return endpoint.close();
    }),
  );
});

async function connected(handler: Handler, more: Parameters<typeof sessionOf>[1] = {}) {
  const endpoint = await fakeEndpoint(handler);
  const session = sessionOf(endpoint, more);
  open.push({ endpoint, session });
  return { endpoint, session };
}

const COUNT = 1_203;
const SELECT = "SELECT ?n ?t { ?s ?n ?t }";
const rows = Array.from({ length: COUNT }, (_, at) => ({ n: typed(`${at}`, "integer"), t: text("x".repeat(at % 50)) }));
const BODY = selected(["n", "t"], rows);
const numbers = (from: number, to: number) => Array.from({ length: to - from }, (_, at) => from + at);

const settled = async (condition: () => boolean): Promise<void> => {
  for (const until = Date.now() + 10_000; !condition() && Date.now() < until;) await Bun.sleep(5);
  expect(condition()).toBeTrue();
};

describe("pages", () => {
  test.each([1_203, 500, 100])("of %i give every row once, each with a request of its own", async (limit) => {
    const { session, endpoint } = await connected(json(BODY));
    const seen: unknown[] = [];
    let pages = 0;
    for (let offset = 0, more = true; more; offset = seen.length, pages += 1) {
      const page = await pageOf(session, SELECT, { offset, limit });
      seen.push(...page.rows.map(([n]) => n));
      more = page.rows.length === limit;
    }
    expect(seen).toEqual(numbers(0, COUNT));
    expect(endpoint.requests.length).toBe(pages);
    expect(new Set(endpoint.requests.map(({ query }) => query))).toEqual(new Set([SELECT]));
    await settled(() => endpoint.sockets.open <= 6);
  });

  test("of groups without an order say from the second on that a row may be missing", async () => {
    const { session } = await connected(json(BODY));
    const said = "The query groups its rows and has no ORDER BY at its end";
    const inside = "SELECT * { { SELECT ?n { ?s ?n ?t } GROUP BY ?n ORDER BY ?n } }";
    for (const [query, offset, isSaid] of [
      [`${SELECT} GROUP BY ?n`, 0, false],
      [`${SELECT} GROUP BY ?n`, 10, true],
      [inside, 10, true],
      [`${inside} ORDER BY ?n`, 10, false],
      [SELECT, 10, false],
    ] as const) {
      const { warnings } = await pageOf(session, query, { offset, limit: 10 });
      expect(warnings.map((message) => message.startsWith(said))).toEqual(isSaid ? [true] : []);
    }
  });

  test("of few rows stand anywhere in the result", async () => {
    const { session } = await connected(json(BODY));
    for (const [offset, limit] of [
      [0, 1],
      [7, 7],
      [1_200, 3],
      [1_202, 1],
      [1_200, 50],
    ] as const) {
      const page = await pageOf(session, SELECT, { offset, limit });
      expect(page.rows.map(([n]) => n)).toEqual(numbers(offset, Math.min(COUNT, offset + limit)));
    }
  });

  test("cut by their size one row before their end go on with the row behind it, and reach the last one", async () => {
    const { session } = await connected(json(BODY));
    const whole = await pageOf(session, SELECT, { offset: 1_100, limit: 103 });
    const cut = await pageOf(session, SELECT, { offset: 1_100, limit: 103, maxBytes: whole.bytes - 1 });
    expect(cut.rows.length).toBe(102);
    const next = await pageOf(session, SELECT, { offset: 1_100 + cut.rows.length, limit: 103 });
    expect(next.rows.map(([n]) => n)).toEqual([1_202]);
  });

  test("past the end, of no row, and a request without a page", async () => {
    const { session } = await connected(json(BODY));
    expect(await pageOf(session, SELECT, { offset: 5_000, limit: 10 })).toMatchObject({
      rows: [],
      columns: ["n", "t"],
    });
    expect(await pageOf(session, SELECT, { offset: 0, limit: 0 })).toMatchObject({ rows: [], columns: ["n", "t"] });
    const all = await pageOf(session, SELECT);
    expect(all.rows.length).toBe(COUNT);
    expect(all.sourceEnd).toEqual({ rowCount: COUNT });
    expect((await pageOf(session, SELECT, { limit: 2_000 })).sourceEnd).toEqual({ rowCount: COUNT });
    expect((await pageOf(session, SELECT, { limit: 500 })).sourceEnd).toEqual({});
    expect((await pageOf(session, SELECT, { offset: 1_000, limit: 500 })).sourceEnd).toEqual({});
  });

  test("close the connection behind their last row", async () => {
    let written = 0;
    const { session, endpoint } = await connected((_, response) => {
      response.writeHead(200, { "content-type": SPARQL_JSON });
      response.write(BODY.slice(0, -4));
      const row = `,${JSON.stringify(rows[0])}`.repeat(1_000);
      const more = (): void => {
        for (; !response.destroyed && response.write(row);) written += 1;
        if (!response.destroyed) response.once("drain", more);
      };
      more();
      return undefined;
    });
    expect((await pageOf(session, SELECT, { offset: 10, limit: 10 })).rows.length).toBe(10);
    await settled(() => endpoint.sockets.open === 0);
    expect(written).toBeLessThan(2_000);
  });
});

describe("an answer", () => {
  test("to ASK is one row, on the first page alone", async () => {
    const { session } = await connected(json('{"head":{},"boolean":false}'));
    expect(await pageOf(session, "ASK { }", { limit: 10 })).toMatchObject({ columns: ["answer"], rows: [[false]] });
    expect(await pageOf(session, "ASK { }", { offset: 1, limit: 10 })).toMatchObject({ rows: [] });
    expect(await pageOf(session, "ASK { }")).toMatchObject({ rows: [[false]] });
  });

  test("to CONSTRUCT is its triples, on pages too", async () => {
    const { session } = await connected(triples('<urn:a> <urn:p> "1" .\n<urn:b> <urn:p> <urn:c> .\n'));
    const page = await pageOf(session, "CONSTRUCT { ?s ?p ?o } { ?s ?p ?o }", { offset: 1, limit: 5 });
    expect(page).toMatchObject({
      columns: ["subject", "predicate", "object", "type"],
      rows: [["urn:b", "urn:p", "urn:c", null]],
    });
  });

  test("that the server cut says so on every page", async () => {
    const headers = {
      "x-sparql-maxrows": "1203",
      "x-sql-message": "RC...: Returning incomplete results.  Activity: 1",
    };
    const { session, endpoint } = await connected(json(BODY, headers, 206));
    for (const offset of [0, 1_000]) {
      expect((await pageOf(session, SELECT, { offset, limit: 500 })).warnings).toEqual([
        "The server ran out of its own time and answered with what it had by then: rows are missing, and a count or a sum is of a part alone. The server says: RC...: Returning incomplete results.",
        "The server gives at most 1,203 rows to one query and this answer has as many, so there may be more. Take them in parts with ORDER BY, LIMIT and OFFSET.",
      ]);
    }
    endpoint.handler = json(BODY);
    expect((await pageOf(session, SELECT, { limit: 500 })).warnings).toEqual([]);
  });

  test("with an error behind its rows is told behind the page, and not where the page ends before it", async () => {
    const broken = `${BODY.slice(0, -3)}\n## Stopped: too many`;
    const { session, endpoint } = await connected(json(broken));
    expect((await pageOf(session, SELECT, { limit: 500 })).rows.length).toBe(500);
    await expect(pageOf(session, SELECT, { offset: 1_000, limit: 500 })).rejects.toMatchObject({
      message: "The server broke off its answer: Stopped: too many",
    });
    await settled(() => endpoint.sockets.open <= 1);
  });

  test("whose words hold the password is not quoted", async () => {
    const { session } = await connected(json(`${BODY.slice(0, -3)} Sorry, hunter2-hunter2`), {
      secretForms: ["hunter2-hunter2"],
    });
    await expect(pageOf(session, SELECT)).rejects.toMatchObject({
      message:
        "The server broke off its answer: (the server's text was withheld because it contained the configured credential)",
    });
  });
});

test("a text the gate refuses is not sent, and SERVICE only from an ordinary connection", async () => {
  const { session, endpoint } = await connected(json(BODY));
  await expect(pageOf(session, "INSERT DATA { }")).rejects.toMatchObject({ kind: "refused-before-send" });
  const service = "SELECT * { SERVICE <http://example.org/sparql> { ?n ?p ?t } }";
  await expect(pageOf({ ...session, readOnly: true }, service)).rejects.toMatchObject({ kind: "refused-before-send" });
  expect(endpoint.requests.length).toBe(0);
  await pageOf(session, service, { limit: 1 });
  expect(endpoint.requests.length).toBe(1);
});

/** An endpoint that says nothing, or sends rows and then nothing. */
const stalled =
  (front?: string): Handler =>
  (_, response) => {
    if (front === undefined) return undefined;
    response.writeHead(200, { "content-type": SPARQL_JSON });
    response.write(front);
    return undefined;
  };
const ROWS_FIRST = `${BODY.slice(0, 4_000).replace(/,\n[^\n]*$/, "")},`;
const MAY_GO_ON = "The request was closed, but the server may still be working on the query, until its own time limit.";
const GIVE_ONE = `${MAY_GO_ON} Add timeout= to Query path to give it one.`;

const run = (session: RunSession, runId?: string, ctx = callOf()) =>
  runStatement(
    session,
    { statement: SELECT, page: { offset: 0, limit: 500 }, ...(runId === undefined ? {} : { runId }) },
    ctx,
  );

const thrown = (work: Promise<unknown>): Promise<{ readonly kind?: string; readonly message: string }> =>
  work.then(
    () => ({ message: "nothing was thrown" }),
    (error: { kind?: string; message: string }) => error,
  );

/** Reads a result to its end, as Studio does. */
async function drained(answer: Awaited<ReturnType<typeof run>>): Promise<void> {
  const [result] = answer.results;
  for (let done = false; !done;) {
    ({ done } = (await result?.next({ maxRows: 100, maxBytes: 1_000_000, measure: () => 1 })) ?? { done: true });
  }
}

describe("a cancel", () => {
  test("while the server looks for the first row says that it may go on", async () => {
    const { session, endpoint } = await connected(stalled());
    const failed = thrown(run(session, "a"));
    await settled(() => endpoint.requests.length === 1);
    expect(await session.runs.cancel("a")).toBeFalse();
    expect(await failed).toMatchObject({ kind: "cancelled", message: GIVE_ONE });
    await settled(() => endpoint.sockets.open === 0);
    expect(await session.runs.cancel("a")).toBeFalse();
  });

  test("gives no advice the connection follows already", async () => {
    const { session, endpoint } = await connected(stalled(), { apiPath: "/sparql?timeout=30" });
    const failed = thrown(run(session, "a"));
    await settled(() => endpoint.requests.length === 1);
    await session.runs.cancel("a");
    expect((await failed).message).toBe(MAY_GO_ON);
  });

  test("behind the head of an answer without a row is the same", async () => {
    const { session, endpoint } = await connected(stalled(BODY.slice(0, 50)));
    const failed = thrown(run(session, "a"));
    await settled(() => endpoint.requests.length === 1);
    await Bun.sleep(50);
    expect(await session.runs.cancel("a")).toBeFalse();
    expect((await failed).message).toBe(GIVE_ONE);
  });

  test("behind rows ends the query", async () => {
    const { session, endpoint } = await connected(stalled(ROWS_FIRST));
    const answer = await run(session, "a");
    const failed = thrown(drained(answer));
    expect(await session.runs.cancel("a")).toBeTrue();
    expect((await failed).message).toBe("The query was cancelled.");
    await settled(() => endpoint.sockets.open === 0);
    expect(await session.runs.cancel("a")).toBeFalse();
  });

  test("of a run that waits for a socket ends it before it was sent", async () => {
    const { session, endpoint } = await connected(stalled());
    const first = Array.from({ length: 6 }, (_, at) => thrown(run(session, `first-${at}`)));
    await settled(() => endpoint.requests.length === 6);
    const failed = thrown(run(session, "a"));
    expect(await session.runs.cancel("a")).toBeTrue();
    expect(await failed).toMatchObject({ kind: "cancelled", message: "The query was cancelled." });
    session.client.close();
    for (const { kind, message } of await Promise.all(first)) {
      expect([kind, message]).toEqual(["connection", "The connection was closed while the query was out."]);
    }
    expect(endpoint.requests.length).toBe(6);
  });

  test("and the end of the call in either order give one answer, and the name is free behind them", async () => {
    for (const order of ["abort", "abort, cancel", "cancel, abort"]) {
      const { session, endpoint } = await connected(stalled());
      const call = new AbortController();
      const failed = thrown(run(session, "a", callOf(20_000, call.signal)));
      await settled(() => endpoint.requests.length === 1);
      const answers = order.split(", ").map((act) => (act === "abort" ? call.abort() : session.runs.cancel("a")));
      for (const answer of await Promise.all(answers)) expect(answer ?? false).toBeFalse();
      expect(await failed).toMatchObject({ kind: "cancelled", message: GIVE_ONE });
      endpoint.handler = json(BODY);
      await drained(await run(session, "a"));
    }
  });

  test("names one run, and a name is one run's until its result is closed", async () => {
    const { session } = await connected(json(BODY));
    const answer = await run(session, "a");
    expect(await session.runs.cancel("b")).toBeFalse();
    await expect(run(session, "a")).rejects.toThrow("already running");
    await answer.results[0]?.close();
    await (await run(session, "a")).results[0]?.close();
    // An ASK is over with its answer.
    const { session: asking } = await connected(json('{"boolean":true}'));
    for (let at = 0; at < 2; at += 1) {
      await runStatement(asking, { statement: "ASK { }", page: { offset: 0, limit: 1 }, runId: "a" }, callOf());
    }
  });
});

describe("the time of a call", () => {
  test("ends a query that waits, by the call's own time", async () => {
    const { session, endpoint } = await connected(stalled());
    const failed = await thrown(run(session, "a", callOf(1_000)));
    expect(failed).toMatchObject({ kind: "timeout", message: `The query took longer than its 1 second. ${GIVE_ONE}` });
    await settled(() => endpoint.sockets.open === 0);
  }, 20_000);

  test("ends one that sends rows, by the connection's limit", async () => {
    const { session } = await connected(stalled(ROWS_FIRST), { statementTimeoutMs: 1_000 });
    const { message } = await thrown(run(session, "a").then(drained));
    expect(message).toBe("The query took longer than its 1 second. The query was cancelled.");
  }, 20_000);

  test("that is over sends nothing", async () => {
    const { session, endpoint } = await connected(json(BODY));
    expect((await thrown(run(session, "a", callOf(-5)))).kind).toBe("timeout");
    expect(endpoint.requests.length).toBe(0);
  });

  test("leaves no timer behind a run", async () => {
    const program = `
      const { sessionOf, pageOf } = await import(${JSON.stringify(`${import.meta.dir}/../helpers/session.ts`)});
      const session = sessionOf({ port: Number(process.argv[1]) });
      await pageOf(session, "SELECT ?n ?t { ?s ?n ?t }", { limit: 5 });
      session.client.close();
    `;
    const { endpoint } = await connected(json(BODY));
    const child = Bun.spawn([process.execPath, "-e", program, String(endpoint.port)], {
      stderr: "pipe",
      timeout: 15_000,
    });
    const [error, code] = await Promise.all([new Response(child.stderr).text(), child.exited]);
    expect({ error, code }).toEqual({ error: "", code: 0 });
  }, 20_000);
});
