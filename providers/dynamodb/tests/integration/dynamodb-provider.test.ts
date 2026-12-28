/**
 * The served record against a server that answers what DynamoDB Local and ScyllaDB were captured to answer, and checks
 * the signature of every request: each call Studio makes, and what may never leave the package: a credential, a write
 * on a read-only connection, and a word of a server that repeats what it was sent.
 */
import { afterEach, describe, expect, test } from "bun:test";
import type { ExecuteRequest } from "@libredb/provider-sdk/calls";
import { dynamodbProviderImpl } from "../../src/provider";
import { capturedAnswers, capturedBody, REFUSALS, type ServerName } from "../helpers/captures";
import { SECRET_ACCESS_KEY, SESSION_TOKEN } from "../helpers/credentials";
import { loopbackEgress, throwingEgress } from "../helpers/egress";
import { errorAnswer, type FakeServer, fakeServer, type Handler } from "../helpers/fake-server";
import { callContext, type Opening, openContext, refusalOf, rowsOf, served } from "../helpers/served";

const ORDERS = "shop.Orders-2026";
const DENIED = errorAnswer("AccessDeniedException", "User is not authorized");
const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function serving(name: ServerName, changed: Record<string, Handler> = {}): Promise<FakeServer> {
  const server = await fakeServer({ ...capturedAnswers(name), ...changed });
  cleanups.push(() => server.close());
  return server;
}

async function session(name: ServerName, changed: Record<string, Handler> = {}, opening: Opening = {}) {
  const server = await serving(name);
  const record = served();
  const { handle } = await record.open(openContext(server.port, opening));
  Object.assign(server.answers, changed);
  let open = true;
  const close = async () => {
    if (open) await record.close(handle, callContext());
    open = false;
  };
  cleanups.push(close);
  const tree = async (request: object): Promise<unknown> =>
    record.objects?.tree?.(handle, request as never, callContext());
  const source = async (table: string) =>
    record.objects?.source?.(handle, { path: [table], kind: "table" }, callContext());
  const panel = async (name: string) =>
    record.monitoring?.panel?.(handle, { panel: name } as never, callContext()) as Promise<unknown>;
  const execute = (statement: string, rest: Partial<ExecuteRequest> = {}) =>
    record.console.execute(handle, { statement, page: { limit: 501, offset: 0 }, ...rest }, callContext());
  return { server, record, handle, tree, source, panel, execute, close };
}

const SCAN_TYPES = '{"Scan": {"TableName": "types"}}';

/** A handler that never answers, and when the first request reached it. */
function stalling(): { readonly handler: Handler; readonly reached: Promise<void> } {
  const { promise, resolve } = Promise.withResolvers<void>();
  return {
    reached: promise,
    handler: () => {
      resolve();
      return undefined;
    },
  };
}

describe("open", () => {
  test("asks for one table's name, once, and nothing else", async () => {
    const { server } = await session("local");
    expect(server.requests.map(({ operation, body }) => [operation, body])).toEqual([["ListTables", { Limit: 1 }]]);
  });

  test("a key that may not list tables opens, and one the server does not know does not", async () => {
    const narrow = await serving("scylla", { ListTables: DENIED });
    const record = served();
    const { handle } = await record.open(openContext(narrow.port));
    expect((await record.health(handle, callContext())).description).toBe("This key may not list tables");
    await record.close(handle, callContext());

    const unknown = await serving("scylla", { ListTables: REFUSALS.scylla["a wrong secret"]! });
    expect((await refusalOf(served().open(openContext(unknown.port)))).kind).toBe("authentication");
    // An idle socket is kept for four seconds, so one that is gone by now was closed with the open.
    await Bun.sleep(300);
    expect(unknown.sockets).toEqual({ dialled: 1, open: 0 });
  });

  test("a wrong secret is refused by its signature", async () => {
    const server = await serving("local");
    const refused = await refusalOf(served().open(openContext(server.port, { connection: { password: "other" } })));
    expect(refused.kind).toBe("authentication");
  });

  test("a refused connection sends nothing", async () => {
    const server = await serving("local");
    const openings: Opening[] = [
      { connection: { password: "" } },
      { connection: { host: "dynamodb.example" } },
      { connection: { host: "dynamodb.eu-west-1.amazonaws.com" } },
      { egress: null },
    ];
    for (const opening of openings) {
      expect((await refusalOf(served().open(openContext(server.port, opening)))).kind).toBe("config");
    }
    expect(server.requests).toEqual([]);
  });

  test("a refusal of Studio's egress service reaches the caller as it is", async () => {
    const server = await serving("local");
    const refusal = new Error("Studio refuses this address");
    const opened = served().open(openContext(server.port, { egress: throwingEgress(refusal) }));
    expect((await refusalOf(opened)).message).toBe(refusal.message);
    expect(server.requests).toEqual([]);
  });

  test("an open that is stopped ends at once", async () => {
    const stop = new AbortController();
    const server = await serving("local", {
      ListTables: () => {
        stop.abort();
        return undefined;
      },
    });
    const opened = served().open(openContext(server.port, { signal: stop.signal }));
    expect((await refusalOf(opened)).kind).toBe("cancelled");
  });
});

describe("the tree and the source", () => {
  test("a list takes the requests it needs", async () => {
    const { tree, server } = await session("local");
    expect(await tree({ action: "containers" })).toEqual({ containers: [] });
    expect(server.requests).toHaveLength(1);
    expect(await tree({ action: "count", container: [] })).toEqual({ counts: { table: { count: 105 } } });
    expect(server.requests).toHaveLength(3);
  });

  test.each(["local", "scylla"] as const)("the %s server's tables, one description and its source", async (name) => {
    const { tree, source } = await session(name);
    const { objects } = (await tree({ action: "list", container: [], kind: "table" })) as { objects: object[] };
    expect(objects).toContainEqual({ path: [ORDERS], name: ORDERS, kind: "table" });
    const { detail } = (await tree({ action: "describe", path: [ORDERS], kind: "table" })) as {
      detail: { columns: { name: string }[]; indexes: { name: string }[] };
    };
    expect(detail.columns.map((column) => column.name)).toEqual([
      ...["customer", "orderNo", "lines", "note", "placedAt", "status", "total"],
    ]);
    expect(detail.indexes.map((index) => index.name)).toEqual(["byStatus", "byDate"]);
    const document = await source(ORDERS);
    expect(document?.parts.map(({ id }) => id)).toEqual(["table", "time-to-live", "sampled"]);
  });

  test("every description at once", async () => {
    const orders = capturedBody("local", "DescribeTable", { TableName: ORDERS });
    const { tree } = await session("local", { DescribeTable: { body: orders } });
    const { details } = (await tree({ action: "describeMany", container: [], kind: "table" })) as { details: object[] };
    expect(details).toHaveLength(105);
  });
});

describe("the console", () => {
  test.each(["local", "scylla"] as const)(
    "reads the %s server's items, with no word where none is due",
    async (name) => {
      const { execute } = await session(name);
      const answer = await execute(SCAN_TYPES);
      expect((await rowsOf(answer)).map(({ id }) => id).toSorted()).toEqual(["all", "sparse"]);
      expect(answer.executionTimeMs).toBeGreaterThanOrEqual(0);
    },
  );

  test("a write is one request with what it answered", async () => {
    const { execute, server } = await session("local");
    const request = {
      DeleteItem: { TableName: "types", Key: { id: { S: "written" } }, ReturnValues: "ALL_OLD" },
    };
    const answer = await execute(JSON.stringify(request));
    expect(await rowsOf(answer)).toEqual([{ id: "written", n: 2 }]);
    expect(answer.warnings).toEqual([{ message: "The write used 1 write unit." }]);
    expect(server.asked()).toEqual(["ListTables", "DeleteItem"]);
  });

  test("PartiQL on a server that has none says what to write", async () => {
    const { execute } = await session("scylla");
    const refused = await refusalOf(execute(`SELECT * FROM "${ORDERS}" WHERE customer = 'c1'`));
    expect(refused).toMatchObject({ kind: "query", message: expect.stringContaining("does not run PartiQL") });
  });

  test("a later page that fails is told as a call's failure is", async () => {
    const { execute, server } = await session("local", {
      Scan: { body: { Items: [{ id: { S: "a" } }], LastEvaluatedKey: { id: { S: "PLANTED" } } } },
    });
    const { results } = await execute(SCAN_TYPES);
    const pull = () => results[0]!.next({ maxRows: 100, maxBytes: 1_048_576, measure: () => 1 });
    expect((await pull()).rows).toEqual([["a"]]);
    server.answers.Scan = errorAnswer("ValidationException", "The key PLANTED is not valid");
    const refused = await refusalOf(pull());
    expect(refused).toMatchObject({ kind: "query", message: expect.stringContaining("go on from the page before") });
    expect(refused.message).not.toContain("PLANTED");
    await results[0]!.close();
  });

  const WRITES = [
    '{"PutItem": {"TableName": "types", "Item": {"id": {"S": "a"}}}}',
    '{"UpdateItem": {"TableName": "types", "Key": {"id": {"S": "a"}}}}',
    '{"DeleteItem": {"TableName": "types", "Key": {"id": {"S": "a"}}}}',
    "INSERT INTO types VALUE {'id': 'a'}",
    "UPDATE types SET n = 1 WHERE id = 'a'",
    "DELETE FROM types WHERE id = 'a'",
    "/* /* */ SELECT */ DELETE FROM types WHERE id = 'a'",
  ];

  test("no write is sent on a read-only connection, and a read is", async () => {
    const { execute, server } = await session("local", {}, { policy: { refuseWrites: true } });
    for (const statement of WRITES) {
      const refused = await refusalOf(execute(statement));
      expect(refused).toMatchObject({ kind: "refused-before-send", outcome: "not-sent" });
    }
    expect(server.asked()).toEqual(["ListTables"]);
    expect(await rowsOf(await execute(SCAN_TYPES))).toHaveLength(2);
  });

  test("nor is one on a read-only open of Studio's, asked of the package itself", async () => {
    const server = await serving("local");
    const impl = dynamodbProviderImpl();
    const { handle } = await impl.open(openContext(server.port, { policy: { readOnly: true } }));
    const statement = WRITES[0]!;
    const refused = await refusalOf(
      impl.console!.execute!(handle, { statement, page: { unlimited: true } }, callContext()),
    );
    expect(refused.kind).toBe("refused-before-send");
    await impl.close(handle, callContext());
    expect(server.asked()).toEqual(["ListTables"]);
  });

  test("a cancel ends its own run and no other", async () => {
    const { handler, reached } = stalling();
    const { execute, record, handle } = await session("local", { Scan: handler });
    const run = refusalOf(execute(SCAN_TYPES, { runId: "run-1" }));
    await reached;
    const cancel = (runId: string) => record.console.cancel?.(handle, { runId }, callContext());
    expect(await cancel("run-2")).toEqual({ cancelled: false });
    expect((await refusalOf(execute(SCAN_TYPES, { runId: "run-1" }))).kind).toBe("refused-before-send");
    expect(await cancel("run-1")).toEqual({ cancelled: true });
    expect((await run).kind).toBe("cancelled");
    expect(await cancel("run-1")).toEqual({ cancelled: false });
  });

  test("a read ends at the statement timeout, at its call's deadline and with its session", async () => {
    const { handler } = stalling();
    const late = await session("local", { Scan: handler }, { statementTimeoutMs: 100 });
    expect((await refusalOf(late.execute(SCAN_TYPES))).kind).toBe("timeout");

    const { record, handle } = await session("local", { Scan: handler });
    const started = performance.now();
    const request = { statement: SCAN_TYPES, page: { unlimited: true } } as const;
    const read = record.console.execute(handle, request, callContext({ deadlineMs: 200 }));
    expect((await refusalOf(read)).message).toContain("did not answer within 1 second");
    expect(performance.now() - started).toBeLessThan(3_000);

    const held = stalling();
    const closed = await session("local", { Scan: held.handler });
    const run = refusalOf(closed.execute(SCAN_TYPES));
    await held.reached;
    await closed.close();
    expect((await run).kind).toBe("cancelled");
  });

  test("a close opens no socket for the reads that were waiting for one", async () => {
    const server = await serving("local", { Scan: () => undefined });
    // A name, so every socket asks the lookup: one that is dialled during the close may never reach the server.
    const egress = loopbackEgress();
    const record = served();
    const { handle } = await record.open(openContext(server.port, { connection: { host: "localhost" }, egress }));
    const request = { statement: SCAN_TYPES, page: { unlimited: true } } as const;
    const runs = Array.from({ length: 6 }, () => refusalOf(record.console.execute(handle, request, callContext())));
    // The open's own request, and the four that may be out at once.
    while (server.requests.length < 5) await Bun.sleep(5);
    await record.close(handle, callContext());
    expect((await Promise.all(runs)).map(({ kind }) => kind)).toEqual(Array(6).fill("cancelled"));
    await Bun.sleep(300);
    expect(egress.resolved).toHaveLength(4);
    expect(server.sockets).toEqual({ dialled: 4, open: 0 });
  });
});

describe("health, the panels and the check", () => {
  test("are served", async () => {
    const orders = capturedBody("local", "DescribeTable", { TableName: ORDERS });
    const { record, handle, panel } = await session("local", { DescribeTable: { body: orders } });
    expect((await record.health(handle, callContext())).description).toBe("Tables can be listed");
    const overview = { metrics: { length: 5, 0: { id: "tables", label: "Tables", value: 105 } } };
    expect(await panel("overview")).toMatchObject({ overview });
    const { tables } = (await panel("tables")) as { tables: { rowCount: number }[] };
    expect([tables.length, tables[0]?.rowCount]).toEqual([100, 40]);
    expect(await record.testConnection?.check?.(handle, callContext())).toEqual({ cautions: [] });
  });

  test("a figure the server does not state is not there", async () => {
    const orders = capturedBody("scylla", "DescribeTable", { TableName: ORDERS });
    const { panel } = await session("scylla", { DescribeTable: { body: orders } });
    expect(await panel("overview")).toMatchObject({ overview: { metrics: { length: 1 } } });
    const { tables } = (await panel("tables")) as { tables: object[] };
    expect(tables[0]).not.toHaveProperty("rowCount");
  });

  test("another panel is not served", async () => {
    const { panel } = await session("local");
    expect((await refusalOf(panel("sessions"))).message).toContain("does not offer");
  });
});

test("a credential is in nothing that is answered or refused, when a server repeats it in every error", async () => {
  const forms = [SECRET_ACCESS_KEY, SESSION_TOKEN].flatMap((secret) => [
    secret,
    encodeURIComponent(secret),
    Buffer.from(secret).toString("base64"),
  ]);
  const operations = Object.keys(capturedAnswers("local"));
  for (const code of ["ValidationException", "AccessDeniedException", "InternalServerError", "NewException"]) {
    const repeating = errorAnswer(code, `sent ${forms.join(" and ")}`);
    const changed = Object.fromEntries(operations.map((operation) => [operation, repeating]));
    const connection = { sessionToken: SESSION_TOKEN };
    const { record, handle, tree, source, panel, execute, server, close } = await session("local", changed, {
      connection,
    });
    const calls: (() => Promise<unknown> | undefined)[] = [
      () => tree({ action: "count", container: [] }),
      () => tree({ action: "list", container: [], kind: "table" }),
      () => tree({ action: "describe", path: [ORDERS], kind: "table" }),
      () => source(ORDERS),
      () => execute(SCAN_TYPES),
      () => execute("DELETE FROM types WHERE id = 'a'"),
      () => record.health(handle, callContext()),
      () => panel("overview"),
      () => panel("tables"),
      () => record.testConnection?.check?.(handle, callContext()),
    ];
    const seen: string[] = [];
    for (const call of calls) {
      const said = await Promise.resolve(call()).catch((error: unknown) => {
        const { message, stack, cause } = error as Error;
        return { message, stack, cause: String(cause), causeStack: (cause as Error | undefined)?.stack };
      });
      seen.push(JSON.stringify(said));
    }
    const text = seen.join("\n");
    expect(server.requests.length).toBeGreaterThan(calls.length);
    expect(text).toContain("text was withheld");
    for (const form of forms) expect(text).not.toContain(form);
    await close();
  }
});
