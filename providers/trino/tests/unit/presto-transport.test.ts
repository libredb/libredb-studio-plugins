/** What Presto's dialect alone reads of a failure, and the categories its other faults fall into. */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { openHttpTransport } from "../../src/http-transport";
import {
  PRESTO_DIALECT,
  TRINO_DIALECT,
  type TrinoDialect,
  type TrinoErrorCategory,
  TrinoTransportError,
} from "../../src/transport";
import { namesWord } from "../../src/reading";
import { loopbackEgress } from "../helpers/egress";
import { fetchHandlerServer, type FetchHandlerServer } from "../helpers/http-server";

const HOST = "faults.test";

let server: FetchHandlerServer;
let error: { errorName: string; errorType: string; message: string };

beforeAll(async () => {
  server = await fetchHandlerServer(() => Response.json({ id: "q", stats: {}, error }));
});

afterAll(() => server.close());

async function categoryOf(message: string, errorName = "SYNTAX_ERROR", dialect: TrinoDialect = PRESTO_DIALECT) {
  error = { errorName, errorType: "USER_ERROR", message };
  const egress = loopbackEgress();
  const endpoint = { host: HOST, port: server.port, secure: false, identity: HOST, tunnelled: false };
  const transport = openHttpTransport(dialect, endpoint, (host) => egress.lookup(host));
  try {
    await transport.query("SELECT 1");
  } catch (thrown) {
    expect(thrown).toBeInstanceOf(TrinoTransportError);
    expect((thrown as Error).message).toBe(message);
    return (thrown as TrinoTransportError).category;
  } finally {
    await transport.close();
  }
  throw new Error("the transport answered where it had to fail");
}

describe("a SYNTAX_ERROR of Presto", () => {
  test.each([
    ["Catalog jmx does not exist"],
    ["line 1:15: Catalog nosuch does not exist"],
    ["line 1:15: Schema nosuch does not exist"],
    ["line 1:15: Table memory.app.gone does not exist"],
    ["line 1:1: View 'memory.app.gone' does not exist"],
    ["line 1:1: Table memory.app.gone not found"],
    ["line 1:8: Column 'gone' cannot be resolved"],
    ["line 1:8: Function gone not registered"],
    ["line 1:15: Table memory.app.a\nb does not exist"],
  ])("is an object that is not there: %s", async (message) => {
    expect(await categoryOf(message)).toBe("unknown-object");
    expect(await categoryOf(message, "SYNTAX_ERROR", TRINO_DIALECT)).toBe("syntax");
    expect(await categoryOf(message, "GENERIC_USER_ERROR")).toBe("engine");
  });

  test.each([
    ["line 1:1: mismatched input 'SELEKT'. Expecting: 'ALTER', 'ANALYZE'"],
    ["line 1:1: Table a does not exist, and more"],
    [`line 1:1: Table ${"a".repeat(501)} does not exist`],
  ])("is one of its syntax otherwise: %s", async (message) => {
    expect(await categoryOf(message)).toBe("syntax");
  });

  test("of a long message is told at once", async () => {
    const started = performance.now();
    for (const text of ["Table ".repeat(11_000), "line 1:1: ".repeat(6_500), `Table ${" ".repeat(65_000)}`]) {
      // oxlint-disable-next-line no-await-in-loop -- one after the other, to be timed.
      expect(await categoryOf(text)).toBe("syntax");
    }
    expect(performance.now() - started).toBeLessThan(1000);
  });
});

test.each<[string, TrinoErrorCategory]>([
  ["NOT_SUPPORTED", "unsupported"],
  ["PERMISSION_DENIED", "auth"],
  ["USER_CANCELED", "cancelled"],
  ["ADMINISTRATIVELY_KILLED", "cancelled"],
  ["READ_ONLY_VIOLATION", "engine"],
  ["UNKNOWN_TRANSACTION", "engine"],
  ["TRANSACTION_ALREADY_ABORTED", "engine"],
])("%s is told as %s", async (name, category) => {
  expect(await categoryOf("said by the server", name)).toBe(category);
});

test("the word OFFSET is looked for in a long text at once", () => {
  const started = performance.now();
  for (const character of ["[", "(", "'", '"', "/*", "--", "$", "OFFSE", " "]) {
    expect(namesWord(character.repeat(256 * 1024), "OFFSET")).toBe(false);
  }
  expect(performance.now() - started).toBeLessThan(1000);
});
