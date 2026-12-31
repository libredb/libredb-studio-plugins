/** The one module that sends: what a request carries, what an answer becomes, and each way a write can end. */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { getEventListeners } from "node:events";
import { REFUSED_LOOPBACK_PORT } from "@libredb/provider-sdk/testing";
import type { Client } from "../../src/client";
import { MAY_HAVE_RUN } from "../../src/errors";
import type { HBaseRequest } from "../../src/requests";
import { BASIC, SIGN_IN } from "../helpers/credentials";
import { clientOf as clientAt, type Direct, failure } from "../helpers/direct";
import { loopbackEgress } from "../helpers/egress";
import { type HBaseServer, MARKED } from "../helpers/hbase-server";
import { startServer } from "../helpers/session";
import { until } from "../helpers/until";

let server: HBaseServer;
const clients: Client[] = [];
beforeEach(async () => {
  server = await startServer();
});
afterEach(() => {
  for (const each of clients.splice(0)) each.close();
});

const PUT: HBaseRequest = {
  name: "put",
  table: "orders",
  row: Buffer.from("r"),
  column: Buffer.from("d:q"),
  value: Buffer.from("1"),
  timestamp: undefined,
};
const DELETE: HBaseRequest = { name: "delete", table: "orders", row: Buffer.from("r"), column: undefined };
const READ: HBaseRequest = { name: "scan", table: "orders", limit: 1, batchSize: 1 };

function clientOf(direct?: Direct, port = server.port): Client {
  const client = clientAt(port, direct);
  clients.push(client);
  return client;
}
const never = () => new AbortController().signal;
const send = (client: Client, request: HBaseRequest, timeoutMs = 10_000, signal = never()) =>
  client.send(request, { signal, timeoutMs });

describe("a request", () => {
  test("stands under the path of the connection, and carries the sign-in in its header alone", async () => {
    server.take = () => ({ body: { Row: [] } });
    await send(clientOf({ fields: { ...SIGN_IN, apiPath: "/gateway/default/hbase/" } }), READ);
    const [request] = server.requests;
    expect(request?.target).toBe("GET /gateway/default/hbase/default%3Aorders/*?limit=1&batchsize=1");
    expect(request?.headers).toMatchObject({
      authorization: `Basic ${BASIC}`,
      accept: "application/json",
      "user-agent": "LibreDB-Studio",
    });
  });

  test("without a sign-in carries no header of one", async () => {
    await send(clientOf(), READ);
    expect(server.requests[0]?.headers).not.toHaveProperty("authorization");
  });

  test("dials through the call's egress service", async () => {
    const egress = loopbackEgress();
    const client = clientOf({ fields: { host: "server.invalid" }, egress });
    await send(client, READ);
    await send(client, PUT);
    expect([...new Set(egress.resolved)]).toEqual(["server.invalid"]);
  });

  test("of a write does not wait for the reads that are out", async () => {
    server.take = ({ path }) => (path === "/namespaces" ? null : undefined);
    const client = clientOf();
    const stopping = new AbortController();
    const reads = Array.from({ length: 6 }, () =>
      failure(send(client, { name: "namespaces" }, 10_000, stopping.signal)),
    );
    await send(client, PUT, 2_000);
    expect(server.writes()).toBe(1);
    expect(server.requests.filter(({ path }) => path === "/namespaces").length).toBeLessThanOrEqual(4);
    stopping.abort();
    expect((await Promise.all(reads)).map(({ kind }) => kind)).toEqual(Array(6).fill("cancelled"));
  });

  test("of a write has a connection of its own, which ends with it", async () => {
    const client = clientOf();
    await send(client, READ);
    const { dialled, open } = server.sockets;
    await send(client, PUT);
    expect(server.sockets.dialled).toBe(dialled + 1);
    await until(() => server.sockets.open === open, 1_000);
  });

  test("with an address that is too long is not sent", async () => {
    const error = await failure(send(clientOf(), { ...PUT, row: Buffer.alloc(13_000) }));
    expect(error).toMatchObject({ kind: "refused-before-send" });
    expect(error.message).toEndWith("Nothing was sent.");
    expect(server.requests).toEqual([]);
  });
});

test("a connection that is read-only sends no write, also past the gate of the editor", async () => {
  const client = clientOf({ readOnly: true });
  for (const request of [PUT, DELETE]) {
    // oxlint-disable-next-line no-await-in-loop -- one after another, so the count below is of each.
    await expect(send(client, request)).rejects.toThrow("read-only");
  }
  expect(server.requests).toEqual([]);
  await send(client, READ);
  expect(server.requests).toHaveLength(1);
});

describe("an answer", () => {
  test("keeps every digit, and tells its size", async () => {
    server.seed("orders", "r", "d:q", "v", "9223372036854775806");
    const { body, bytes, parts } = await send(clientOf(), READ);
    expect(JSON.stringify(body)).toContain('"timestamp":9223372036854775806');
    expect([bytes > 50, parts > 5]).toEqual([true, true]);
  });

  test("of another form, encoding or depth is refused", async () => {
    const client = clientOf();
    server.take = () => ({ body: "<html>" });
    expect((await failure(send(client, READ))).message).toBe(
      "The server's answer is not one of HBase. Check Host, Port and Path prefix.",
    );
    server.take = () => ({ body: "[]", headers: { "content-encoding": "gzip" } });
    expect((await failure(send(client, READ))).message).toContain("not one of HBase");
    server.take = () => ({ body: "[".repeat(17) + "]".repeat(17) });
    expect((await failure(send(client, READ))).message).toContain("deeper than 16 levels");
    server.take = () => ({ body: `[${"0,".repeat(1_000_000)}0]` });
    expect((await failure(send(client, READ))).message).toContain("more than 1,000,000 values");
    server.take = () => ({ body: "x".repeat(33 * 1_048_576) });
    expect(await failure(send(client, READ))).toMatchObject({
      kind: "byte-budget-refusal",
      message: "The answer is larger than 32 MiB, the most one request may take.",
    });
  });

  test("that is no HTTP says that the port may speak TLS", async () => {
    server.take = (_request, response) => {
      // The alert a port with TLS sends to a request in the clear.
      response.socket?.end(Buffer.from([0x15, 3, 3, 0, 2, 2, 80]));
      return null;
    };
    expect(await failure(send(clientOf(), READ))).toMatchObject({
      kind: "connection",
      message: "The server does not answer in HTTP on this port. Where it speaks TLS, choose an SSL mode.",
    });
  });

  test("to a write that holds anything leaves open what became of it", async () => {
    server.take = () => ({ body: "<html>" });
    const error = await failure(send(clientOf(), PUT));
    expect(error.message).toBe(
      `The server's answer is not one of HBase. Check Host, Port and Path prefix. ${MAY_HAVE_RUN}`,
    );
    expect(error.fate).toBe("unknown");
  });

  test("to a write that is encoded, too large or an upgrade leaves it open too", async () => {
    const client = clientOf();
    server.take = () => ({ body: "", headers: { "content-encoding": "gzip" } });
    expect(await failure(send(client, PUT))).toMatchObject({ kind: "connection", fate: "unknown" });
    server.take = () => ({ body: "x".repeat(33 * 1_048_576) });
    expect(await failure(send(client, PUT))).toMatchObject({ kind: "byte-budget-refusal", fate: "unknown" });
    server.take = (_request, response) => {
      response.socket?.write("HTTP/1.1 101 Switching Protocols\r\nconnection: upgrade\r\nupgrade: other\r\n\r\n");
      return null;
    };
    expect(await failure(send(client, PUT))).toMatchObject({ kind: "connection", fate: "unknown" });
  });

  test("of another success than HBase answers with is none", async () => {
    server.take = () => ({ status: 202, body: "" });
    for (const request of [PUT, DELETE]) {
      // oxlint-disable-next-line no-await-in-loop -- one write after another.
      expect(await failure(send(clientOf(), request))).toMatchObject({ fate: "unknown", status: 202 });
    }
  });

  test("that is a refusal is told without a word of it", async () => {
    const client = clientOf({ fields: SIGN_IN });
    for (const status of [400, 401, 403, 404, 500, 503]) {
      server.take = () => ({ status, body: `${MARKED} ${BASIC}`, headers: { "www-authenticate": MARKED } });
      for (const request of [READ, PUT, DELETE]) {
        // oxlint-disable-next-line no-await-in-loop -- one status after another.
        const error = await failure(send(client, request));
        expect(error.status).toBe(status);
        expect(`${error.message} ${error.stack}`).not.toContain(MARKED);
        expect(error.message).not.toContain(BASIC);
      }
    }
  });

  test("that sends elsewhere is not followed", async () => {
    const other = await startServer();
    server.take = () => ({ status: 307, headers: { location: `http://127.0.0.1:${other.port}/` } });
    const client = clientOf({ fields: SIGN_IN });
    expect((await failure(send(client, READ))).message).toContain("redirect, which is not followed");
    expect((await failure(send(client, PUT))).message).toEndWith(MAY_HAVE_RUN);
    expect(other.requests).toEqual([]);
  });
});

describe("a write that has no answer", () => {
  test("was not carried out where nobody listens", async () => {
    const error = await failure(send(clientOf({}, REFUSED_LOOPBACK_PORT), PUT));
    expect(error.message).toEndWith("Check Host, Port and the network path. Nothing was written.");
    expect(error).toMatchObject({ kind: "connection", fate: "not-written" });
    expect((await failure(send(clientOf({}, REFUSED_LOOPBACK_PORT), READ))).message).not.toContain("written");
  });

  test("may have been carried out where the connection ends behind it", async () => {
    server.take = (_request, response) => {
      response.socket?.destroy();
      return null;
    };
    for (const request of [PUT, DELETE]) {
      // oxlint-disable-next-line no-await-in-loop -- one write after another.
      const error = await failure(send(clientOf(), request));
      expect(error.message).toEndWith(MAY_HAVE_RUN);
      expect(error).toMatchObject({ kind: "connection", fate: "unknown" });
    }
    await Bun.sleep(30);
    expect(server.writes()).toBe(2);
  });

  test("may have been carried out where it takes too long", async () => {
    server.take = () => null;
    const error = await failure(send(clientOf(), PUT, 200));
    expect(error).toMatchObject({ kind: "timeout", fate: "unknown" });
    expect(error.message).toBe(`The server did not answer within 1 second. ${MAY_HAVE_RUN}`);
    expect((await failure(send(clientOf(), READ, 200))).message).toBe("The server did not answer within 1 second.");
  });

  test("was not sent where no time is left, the run was stopped, or the connection is closed", async () => {
    const client = clientOf();
    expect(await failure(send(client, PUT, 0))).toMatchObject({
      kind: "timeout",
      fate: "not-written",
      message: "No time was left to send the request. Nothing was written.",
    });
    expect(await failure(send(client, PUT, 1_000, AbortSignal.abort()))).toMatchObject({
      kind: "cancelled",
      fate: "not-written",
      message: "The request was cancelled. Nothing was written.",
    });
    client.close();
    expect(await failure(send(client, PUT))).toMatchObject({ kind: "connection", fate: "not-written" });
    expect(await failure(send(client, READ))).toMatchObject({
      fate: undefined,
      message: "The connection was closed before the request was sent.",
    });
    expect(server.requests).toEqual([]);
  });

  test("may have been carried out where the connection is closed while it is out", async () => {
    const client = clientOf();
    server.take = () => {
      client.close();
      return null;
    };
    expect((await failure(send(client, PUT))).message).toBe(
      `The connection was closed before the server answered. ${MAY_HAVE_RUN}`,
    );
  });
});

describe("a stop", () => {
  test("ends a read at once, and leaves a write that is out its answer", async () => {
    let answer: (() => void) | undefined;
    server.take = () =>
      new Promise((resolve) => {
        answer = () => resolve({ body: "" });
      });
    const client = clientOf();
    const [reading, writing] = [new AbortController(), new AbortController()];
    const read = failure(send(client, READ, 10_000, reading.signal));
    await until(() => server.requests.length > 0);
    reading.abort();
    expect(await read).toMatchObject({ kind: "cancelled", message: "The request was cancelled." });
    const written = send(client, PUT, 10_000, writing.signal);
    await until(() => server.writes() > 0);
    writing.abort();
    await Bun.sleep(50);
    answer?.();
    expect(await written).toEqual({ body: undefined, bytes: 0, parts: 0 });
  });

  test("waits five seconds for the answer to a write, and no longer", async () => {
    server.take = () => null;
    const stopping = new AbortController();
    const written = failure(send(clientOf(), PUT, 20_000, stopping.signal));
    await until(() => server.writes() > 0);
    const real = globalThis.setTimeout;
    const waits: unknown[] = [];
    const timers = spyOn(globalThis, "setTimeout").mockImplementation(((work: () => void, ms?: number) => {
      waits.push(ms);
      return real(work, 20);
    }) as typeof setTimeout);
    try {
      stopping.abort();
      expect(await written).toMatchObject({ kind: "cancelled", fate: "unknown" });
      expect(waits).toContain(5_000);
    } finally {
      timers.mockRestore();
    }
  });

  test("that never came leaves no listener behind", async () => {
    const quiet = new AbortController();
    for (const request of [READ, PUT]) {
      // oxlint-disable-next-line no-await-in-loop -- one request after another.
      await send(clientOf(), request, 10_000, quiet.signal);
    }
    expect(getEventListeners(quiet.signal, "abort")).toEqual([]);
  });

  test("lets go of its timer once the write is answered, and of the signal", async () => {
    let answer: (() => void) | undefined;
    server.take = (_request, response) => {
      answer = () => response.end("");
      return null;
    };
    const stopping = new AbortController();
    const started = spyOn(globalThis, "setTimeout");
    const ended = spyOn(globalThis, "clearTimeout");
    try {
      const written = send(clientOf(), PUT, 10_000, stopping.signal);
      await until(() => server.writes() > 0);
      stopping.abort();
      const waiting = started.mock.results.find((_, at) => started.mock.calls[at]?.[1] === 5_000)?.value as unknown;
      expect(waiting).toBeDefined();
      answer?.();
      await written;
      expect(ended.mock.calls.map(([timer]) => timer as unknown)).toContain(waiting);
    } finally {
      started.mockRestore();
      ended.mockRestore();
    }
    expect(getEventListeners(stopping.signal, "abort")).toEqual([]);
  });
});
