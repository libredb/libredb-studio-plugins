/** What every request carries, by what the user may change, and which answers are none of Proton's. */
import { afterEach, describe, expect, test } from "bun:test";
import { type Access, type Client, createClient } from "../../src/client";
import { readConnectionOptions } from "../../src/connection-options";
import { TimeplusError } from "../../src/errors";
import { BASIC, SIGN_IN } from "../helpers/credentials";
import { passThroughEgress } from "../helpers/egress";
import { type FakeServer, fakeServer, type Handler, silent, table } from "../helpers/fake-server";

const ends: (() => unknown)[] = [];
afterEach(async () => {
  await Promise.all(ends.splice(0).map((end) => end()));
});

const bounds = (timeoutMs = 5_500) => ({ signal: new AbortController().signal, timeoutMs });
const SQL = { sql: "SELECT 1" };
const ONE = table(["1 uint8"], [[1]]);

async function against(handler: Handler, access?: Access, connection: Readonly<Record<string, unknown>> = {}) {
  const server: FakeServer = await fakeServer({ "SELECT 1": handler });
  const options = readConnectionOptions({
    connection: { host: "127.0.0.1", port: server.port, ...SIGN_IN, ...connection } as never,
  });
  const client: Client = createClient(options, passThroughEgress());
  if (access !== undefined) client.use(access);
  ends.push(
    () => client.close(),
    () => server.close(),
  );
  return { server, client };
}

const thrownBy = async (work: Promise<unknown>): Promise<TimeplusError> => {
  const error = await work.then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  if (!(error instanceof TimeplusError)) throw new Error(`expected a refusal, got ${String(error)}`);
  return error;
};

describe("the parameters", () => {
  const PLAIN = { default_format: "JSONCompact", query_id: "one", database: "shop" };
  const SETTINGS = {
    query_mode: "snapshot",
    max_query_size: "1100000",
    output_format_json_quote_64bit_integers: "0",
    output_format_json_quote_decimals: "1",
    output_format_json_quote_denormals: "1",
    output_format_decimal_trailing_zeros: "1",
    output_format_json_escape_forward_slashes: "0",
    max_execution_time: "5",
  };

  test.each([
    ["before the open", undefined, PLAIN, false],
    ["of a user that may change all", { level: 0, readOnly: false }, { ...PLAIN, ...SETTINGS }, false],
    ["of such a user, read-only", { level: 0, readOnly: true }, { ...PLAIN, ...SETTINGS, readonly: "1" }, false],
    [
      "of such a user, read-only, for a read through a function",
      { level: 0, readOnly: true },
      { ...PLAIN, ...SETTINGS, readonly: "2" },
      true,
    ],
    ["of a user that may change nothing", { level: 1, readOnly: true }, PLAIN, false],
    ["of a user that may not write", { level: 2, readOnly: true }, { ...PLAIN, ...SETTINGS }, false],
  ] as const)("%s", async (_who, access, expected, readsStreamFunctions) => {
    const { server, client } = await against(ONE, access, { database: "shop" });
    await client.send({ ...SQL, queryId: "one", readsStreamFunctions }, bounds());
    expect(server.requests[0]?.params).toEqual(expected);
  });

  test("a statement always has a name", async () => {
    const { server, client } = await against(ONE);
    await client.send(SQL, bounds());
    await client.sendAside(SQL, bounds());
    const names = server.requests.map(({ params }) => params.query_id);
    expect(new Set(names).size).toBe(2);
    for (const name of names) expect(name).toMatch(/^[0-9a-f-]{36}$/);
  });
});

test.each([
  ["a redirect", { status: 307, headers: { location: "http://127.0.0.1/" } }, "is not followed"],
  ["a list", { text: "[]" }, "not one of Timeplus Proton"],
  ["no JSON", { text: "Ok." }, "not one of Timeplus Proton"],
  ["the password's header", table(["a string"], [[BASIC]]), "repeats the Authorization header"],
  ["a proxy's refusal", { status: 401, text: "" }, "refuses this with HTTP 401"],
  ["a missing page", { status: 404, text: "" }, "HTTP 404. Check Host and Port."],
  ["an error in the JSON", { text: '{"exception":"Code: 241. DB::Exception: Too much. (X)"}' }, "Too much."],
] as const)("%s is a failure", async (_what, handler, sentence) => {
  const { client } = await against(handler as Handler);
  expect((await thrownBy(client.send(SQL, bounds()))).message).toContain(sentence);
});

test("an answer that is another protocol's is a failure", async () => {
  const { client } = await against((_request, response) => {
    response.socket?.write("HTTP/1.1 101 Switching Protocols\r\n\r\n");
    return undefined;
  });
  expect((await thrownBy(client.send(SQL, bounds(2_000)))).message).toContain(
    "switched the connection to another protocol",
  );
});

test("an answer may take its time and no longer, and nothing is sent without any", async () => {
  const { server, client } = await against(silent);
  expect(await thrownBy(client.send(SQL, bounds(1_100)))).toMatchObject({
    kind: "timeout",
    message: "The server did not answer within 1 s.",
    facts: { unsettled: true },
  });
  const { length } = server.requests;
  expect((await thrownBy(client.send(SQL, bounds(0)))).kind).toBe("timeout");
  expect(server.requests).toHaveLength(length);
});

test("what ends a statement never waits behind the statements", async () => {
  const server = await fakeServer({ "SELECT 1": silent, "SELECT 2": ONE });
  const connection = { host: "127.0.0.1", port: server.port, ...SIGN_IN } as never;
  const client = createClient(readConnectionOptions({ connection }), passThroughEgress());
  ends.push(
    () => client.close(),
    () => server.close(),
  );
  const open = Array.from({ length: 8 }, () => client.send(SQL, bounds()).catch(() => undefined));
  expect((await client.sendAside({ sql: "SELECT 2" }, bounds(2_000))).body).toBeDefined();
  client.close();
  expect(client.closed).toBe(true);
  await Promise.all(open);
});

test("the native port is named where a connection fails on it", async () => {
  const options = readConnectionOptions({ connection: { host: "127.0.0.1", port: 8463, ...SIGN_IN } as never });
  const client = createClient(options, {
    lookup: () => (_host: string, _options: unknown, answer: unknown) =>
      (answer as (error: Error) => void)(new Error("no")),
  } as never);
  ends.push(() => client.close());
  const { message } = await thrownBy(client.send(SQL, bounds()));
  // The port may be in use on this machine, so only the sentence of a failed connection is held.
  if (!message.includes("not one of")) expect(message).toContain("8463 is the native port: use 8123.");
});
