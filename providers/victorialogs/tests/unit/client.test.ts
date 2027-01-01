/** The client against a fake server on a real socket: what a request holds, and what each way it can fail becomes. */
import { afterEach, describe, expect, test } from "bun:test";
import { type Client, createClient } from "../../src/client";
import { readConnectionOptions } from "../../src/connection-options";
import { VictoriaLogsError } from "../../src/errors";
import type { ApiRequest } from "../../src/routes";
import { BASIC, PASSWORD, TOKEN, USER_FIELDS } from "../helpers/credentials";
import { passThroughEgress } from "../helpers/egress";
import { errorAnswer, type FakeServer, fakeServer, type Handler, list, rows } from "../helpers/fake-server";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  // oxlint-disable-next-line no-await-in-loop -- the client is closed before its server, in the order they were made.
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function clientOf(
  answers: Record<string, Handler>,
  connection: Record<string, string> = USER_FIELDS,
): Promise<{ client: Client; server: FakeServer }> {
  const server = await fakeServer(answers);
  const fields = { host: "127.0.0.1", port: server.port, ...connection };
  const client = createClient(readConnectionOptions({ connection: fields }), passThroughEgress());
  cleanups.push(() => server.close());
  cleanups.push(() => client.close());
  return { client, server };
}

const bounds = (timeoutMs = 5_000, signal = new AbortController().signal) => ({ signal, timeoutMs });
const FIELDS: ApiRequest = { route: "fields", params: { query: "*", start: "1", end: "2" } };
const QUERY: ApiRequest = { route: "query", params: { query: "x & y=1" }, answers: "lines" };

async function refusal(work: Promise<unknown>): Promise<VictoriaLogsError> {
  const error = await work.then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  if (!(error instanceof VictoriaLogsError)) throw new Error(`expected a refusal, got ${String(error)}`);
  return error;
}

describe("a request", () => {
  test("is a form of the table's, signed in, for the tenant, and its answer the JSON as it is", async () => {
    const { client, server } = await clientOf(
      { fields: list("\u20ac") },
      { ...USER_FIELDS, tenant: "7:2", apiPath: "/logs/" },
    );
    const body = { values: [{ value: "\u20ac", hits: 1 }] };
    expect(await client.send(FIELDS, bounds())).toEqual({
      lines: [],
      data: body,
      bytes: Buffer.byteLength(JSON.stringify(body)),
      partial: undefined,
    });
    expect(server.requests).toHaveLength(1);
    const [{ method, url, headers, params }] = server.requests as [FakeServer["requests"][number]];
    expect([method, url]).toEqual(["POST", "/logs/select/logsql/stream_field_names"]);
    expect(params).toEqual({ query: "*", start: "1", end: "2", allow_partial_response: "0", timeout: "6000ms" });
    expect(headers).toMatchObject({
      authorization: `Basic ${BASIC}`,
      "user-agent": "LibreDB-Studio",
      "content-type": expect.stringContaining("application/x-www-form-urlencoded"),
      accountid: "7",
      projectid: "2",
    });
  });

  test("for the version is a GET without a parameter", async () => {
    const { client, server } = await clientOf({ buildInfo: { body: {} } });
    await client.send({ route: "buildInfo" }, bounds());
    expect([server.requests[0]?.method, server.requests[0]?.url]).toEqual(["GET", "/select/buildinfo"]);
  });

  test("carries a token, or nothing where there is nothing", async () => {
    const token = await clientOf({ fields: list() }, { password: TOKEN });
    await token.client.send(FIELDS, bounds());
    expect(token.server.requests[0]?.headers.authorization).toBe(`Bearer ${TOKEN}`);
    const none = await clientOf({ fields: list() }, {});
    await none.client.send(FIELDS, bounds());
    for (const name of ["authorization", "accountid", "projectid"]) {
      expect(none.server.requests[0]?.headers).not.toHaveProperty(name);
    }
  });
});

describe("the answer of a query", () => {
  const NDJSON = { "content-type": "application/stream+json" };

  test("is its lines, each by its fields, and an empty text is none", async () => {
    const { client, server } = await clientOf({ query: rows({ _time: "t", _msg: "a\nb" }, { b: "1", a: "2" }) });
    const { lines, data } = await client.send(QUERY, bounds());
    expect([lines.map((line) => [...line]), data]).toEqual([
      [
        [
          ["_time", "t"],
          ["_msg", "a\nb"],
        ],
        [
          ["b", "1"],
          ["a", "2"],
        ],
      ],
      undefined,
    ]);
    expect(server.requests[0]?.params.query).toBe("x & y=1");
    server.answers.set("query", rows());
    expect((await client.send(QUERY, bounds())).lines).toEqual([]);
  });

  test.each([
    ["true", true],
    ["false", false],
    [undefined, undefined],
    ["maybe", undefined],
  ])("says %p of a part of the storage where the header is that", async (header, partial) => {
    const headers = { ...NDJSON, ...(header === undefined ? {} : { "VL-Partial-Response": header }) };
    const { client } = await clientOf({ query: { headers, body: "" } });
    expect((await client.send(QUERY, bounds())).partial).toBe(partial);
  });

  test("that ends early is no answer, in the middle of a line and at the end of one", async () => {
    const early = {
      kind: "database",
      message:
        "The server ended the answer before it was complete, as it does at its own time limit. Narrow the range or the query.",
    };
    const { client, server } = await clientOf({ query: { headers: NDJSON, body: '{"a":"b"}\n{"a":' } });
    expect(await refusal(client.send(QUERY, bounds()))).toMatchObject(early);
    for (const text of ['{"a":"b"}\n{"a":', '{"a":"b"}\n']) {
      server.answers.set("query", (_request, response) => {
        response.writeHead(200, NDJSON);
        response.write(text, () => response.destroy());
        return undefined;
      });
      // oxlint-disable-next-line no-await-in-loop -- one answer at a time, so a failure names it.
      expect(await refusal(client.send(QUERY, bounds()))).toMatchObject(early);
    }
  });

  test.each<[string, string, Handler]>([
    ["no JSON", "connection", { headers: NDJSON, body: "x\n" }],
    ["an empty line", "connection", { headers: NDJSON, body: "\n" }],
    ["a line that is a list", "connection", { headers: NDJSON, body: "[]\n" }],
    ["a field that is no text", "connection", { headers: NDJSON, body: '{"a":1}\n' }],
    ["an empty page of a gateway", "connection", { headers: { "content-type": "text/html" }, body: "" }],
    ["nested too deeply", "byte-budget-refusal", { headers: NDJSON, body: `${"[".repeat(40)}${"]".repeat(40)}\n` }],
  ])("with %s is none", async (_what, kind, answer) => {
    const { client } = await clientOf({ query: answer });
    expect<string>((await refusal(client.send(QUERY, bounds()))).kind).toBe(kind);
  });
});

describe("an answer that is none of VictoriaLogs's", () => {
  test.each<[string, Handler, string]>([
    ["no JSON", { body: "<html></html>" }, "connection"],
    ["a list", { body: "[]" }, "connection"],
    ["null", { body: "null" }, "connection"],
    ["nested too deeply", { body: `{"a":${"[".repeat(40)}${"]".repeat(40)}}` }, "byte-budget-refusal"],
    ["a switch of protocols", { status: 101, headers: { connection: "x" } }, "connection"],
    ["an encoding nobody asked for", { headers: { "content-encoding": "br" }, body: "x" }, "connection"],
  ])("%s", async (_what, answer, kind) => {
    const { client, server } = await clientOf({ fields: answer });
    expect<string>((await refusal(client.send(FIELDS, bounds()))).kind).toBe(kind);
    expect(server.requests.length).toBeLessThanOrEqual(1);
  });

  test("a switch of protocols is refused by its status", async () => {
    const { client } = await clientOf({ fields: { status: 101, headers: { connection: "x" } } });
    expect((await refusal(client.send(FIELDS, bounds()))).message).toStartWith(
      "The server switched the connection to another protocol",
    );
  });

  test("a redirect is not followed, and the password goes nowhere else", async () => {
    const other = await fakeServer({ fields: list() });
    cleanups.push(() => other.close());
    const location = `http://127.0.0.1:${other.port}/select/logsql/stream_field_names`;
    const { client, server } = await clientOf({ fields: { status: 302, headers: { location } } });
    const refused = await refusal(client.send(FIELDS, bounds()));
    expect(refused.kind).toBe("connection");
    expect(refused.message).toContain("redirect");
    expect(refused.message).not.toContain("127.0.0.1");
    expect(server.requests).toHaveLength(1);
    expect(other.sockets.dialled).toBe(0);
  });
});

describe("a request that ends early", () => {
  const stall: Handler = () => undefined;

  test("by its time", async () => {
    const { client } = await clientOf({ fields: stall });
    expect(await refusal(client.send(FIELDS, bounds(50)))).toMatchObject({
      kind: "timeout",
      message: "The server did not answer within 1 second.",
    });
    // The last of a call's requests has what the others left, and the user waited for them all.
    expect((await refusal(client.send(FIELDS, { ...bounds(50), callMs: 60_000 }))).message).toBe(
      "The server did not answer within 60 seconds.",
    );
  });

  test("before it was sent", async () => {
    const { client, server } = await clientOf({ fields: list() });
    expect((await refusal(client.send(FIELDS, bounds(0)))).message).toBe("No time was left to send the request.");
    expect(await refusal(client.send(FIELDS, bounds(5_000, AbortSignal.abort())))).toMatchObject({
      kind: "cancelled",
      message: "The request was cancelled.",
    });
    client.close();
    expect((await refusal(client.send(FIELDS, bounds()))).message).toBe(
      "The connection was closed before the request was sent.",
    );
    expect(server.requests).toEqual([]);
  });

  test("by a cancel, which closes its socket, and the next request is answered", async () => {
    const stop = new AbortController();
    const { client, server } = await clientOf({
      buildInfo: { body: {} },
      fields: () => {
        stop.abort();
        return undefined;
      },
    });
    expect((await refusal(client.send(FIELDS, bounds(5_000, stop.signal)))).kind).toBe("cancelled");
    await client.send({ route: "buildInfo" }, bounds());
    expect(server.sockets).toEqual({ dialled: 2, open: 1 });
  });

  test("by a server that breaks off, and it is not sent again", async () => {
    const { client, server } = await clientOf({
      fields: (_request, response) => {
        response.destroy();
        return undefined;
      },
    });
    expect((await refusal(client.send(FIELDS, bounds()))).kind).toBe("connection");
    expect(server.requests).toHaveLength(1);
  });
});

test("a failure of the network holds no password", async () => {
  const { client, server } = await clientOf({});
  await server.close();
  const refused = await refusal(client.send(FIELDS, bounds()));
  expect(refused.kind).toBe("connection");
  expect(refused.message).toEndWith("Check Host, Port and the network path, and whether the port speaks TLS.");
  for (const secret of [PASSWORD, BASIC]) expect(refused.stack).not.toContain(secret);
});

test("a server that echoes the sign-in is not shown, in an answer or in a refusal", async () => {
  for (const [connection, secrets] of [
    [USER_FIELDS, [PASSWORD, BASIC]],
    [{ password: TOKEN }, [TOKEN]],
  ] as const) {
    for (const secret of secrets) {
      // oxlint-disable-next-line no-await-in-loop -- one server at a time, so a failure names its secret.
      const { client, server } = await clientOf({ fields: list(`x ${secret} y`) }, connection);
      // oxlint-disable-next-line no-await-in-loop -- as above.
      const answered = await refusal(client.send(FIELDS, bounds()));
      expect(answered.message).toContain("repeats the password or token");
      server.answers.set("fields", errorAnswer(400, `you sent ${secret}`));
      // oxlint-disable-next-line no-await-in-loop -- as above.
      expect((await refusal(client.send(FIELDS, bounds()))).message).not.toContain(secret);
    }
  }
});

test("a password is found in an answer that writes its signs by their number, in a field, a stream's name and a packed field", async () => {
  const password = `aB3<d'E"f\\6gH9&j`;
  const signs = (text: string) => JSON.stringify(text).replaceAll("<", "\\u003c").replaceAll("'", "\\u0027");
  const stream = `{app=${JSON.stringify(password)}}`;
  for (const text of [`x ${password} y`, stream, `{"app":${signs(password)}}`, `_stream=${signs(stream)}`]) {
    // oxlint-disable-next-line no-await-in-loop -- one answer at a time, so a failure names it.
    const { client } = await clientOf(
      { query: { headers: { "content-type": "application/stream+json" }, body: `{"_msg":${signs(text)}}\n` } },
      { ...USER_FIELDS, password },
    );
    // oxlint-disable-next-line no-await-in-loop -- as above.
    expect((await refusal(client.send(QUERY, bounds()))).message).toContain("repeats the password or token");
  }
});

test("an answer with too many values, or too large, says what makes it smaller, by what was asked for", async () => {
  const body = `{"values":[${"1,".repeat(1_000_001)}1]}`;
  const large = "x".repeat(33 * 1_048_576);
  const { client, server } = await clientOf({ fields: { body }, steps: { body } });
  server.answers.set("query", { headers: { "content-type": "application/stream+json" }, body });
  const said = async (request: ApiRequest) =>
    (await refusal(client.send(request, bounds(20_000)))).message.replace(/^.* may take\./, "");
  const each = async () => ({
    fields: await said(FIELDS),
    steps: await said({ route: "steps" }),
    lines: await said(QUERY),
    rows: await said({ route: "query", answers: "rows" }),
  });
  const expected = {
    fields: "",
    steps: " Take fewer series with | stats by, or a longer step.",
    lines: " Read fewer lines with limit, or a shorter range.",
    rows: " Take fewer rows with | limit, or fewer fields with | fields.",
  };
  expect(await each()).toEqual(expected);
  for (const route of ["fields", "steps", "query"]) server.answers.set(route, { body: large });
  expect(await each()).toEqual(expected);
});
