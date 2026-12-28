/** The protocol over HTTP, against a server in the test process. */
import { afterEach, describe, expect, test } from "bun:test";
import { REFUSED_LOOPBACK_PORT } from "@libredb/provider-sdk/testing";
import type { ConnectionInput } from "../../src/connection-options";
import { HiveError, MalformedError } from "../../src/errors";
import { decodeReply, encodeCall } from "../../src/thrift/codec";
import { connect, MESSAGE_MAX_BYTES } from "../../src/transport";
import { endpointAt, LOOPBACK_EGRESS } from "../helpers/endpoint";
import { type HiveServer, type HiveServerOptions, startHiveServer } from "../helpers/hive-server";

const servers: HiveServer[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.stop()));
});

async function started(options: Partial<HiveServerOptions>): Promise<HiveServer> {
  const server = await startHiveServer({ mode: "http", answer: () => [[1, { i32: 1 }]], ...options });
  servers.push(server);
  return server;
}

const CALL = encodeCall("Call", 1, []);
const LOGIN = { thriftTransport: "http", user: "alice", password: "pass-of-alice" };

async function called(port: number, connection: ConnectionInput["connection"] = LOGIN, signal?: AbortSignal) {
  const transport = await connect(endpointAt(port, connection), LOOPBACK_EGRESS, AbortSignal.timeout(5_000));
  try {
    return await transport.call(CALL, signal ?? AbortSignal.timeout(5_000));
  } finally {
    transport.close();
  }
}

async function failure(work: Promise<unknown>): Promise<HiveError> {
  const error = await work.then(
    () => undefined,
    (reason: unknown) => reason,
  );
  if (!(error instanceof HiveError)) throw new Error(`expected a failure of the package, got ${String(error)}`);
  return error;
}

describe("a call over HTTP", () => {
  test("is one POST with the login on it, to cliservice where the path is empty", async () => {
    const urls: string[] = [];
    const server = await started({
      http(_headers, url) {
        urls.push(url);
        return undefined;
      },
    });
    expect(
      decodeReply(await called(server.port), "Call", 1)
        .struct(0)
        ?.number(1),
    ).toBe(1);
    await called(server.port, { ...LOGIN, apiPath: "gateway/hive" });
    await called(server.port, { thriftTransport: "http", thriftAuth: "none" });
    expect(urls).toEqual(["/cliservice", "/gateway/hive", "/cliservice"]);
    const basic = `Basic ${Buffer.from("alice:pass-of-alice").toString("base64")}`;
    expect(server.headers.map((headers) => headers.authorization)).toEqual([basic, basic, undefined]);
    expect(server.headers[0]?.["content-type"]).toBe("application/x-thrift");
  });

  test.each([
    [{ status: 401, body: "bad pass-of-alice" }, "authentication", "The server refused the user or the password."],
    [{ status: 401, headers: { "WWW-Authenticate": "Negotiate" } }, "config", "Kerberos"],
    [{ status: 404 }, "config", "no Thrift endpoint at this path"],
    [{ status: 405 }, "config", "no Thrift endpoint at this path"],
    [{ status: 502, body: "pass-of-alice" }, "connection", "The server answered with HTTP status 502."],
    [{ status: 200, headers: { "Content-Encoding": "gzip" }, body: "x" }, "connection", "not HiveServer2's protocol"],
  ] as const)("the answer %j is named and its body never quoted", async (http, kind, words) => {
    const server = await started({ http: () => http });
    const error = await failure(called(server.port));
    expect(error.kind).toBe(kind);
    expect(error.message).toContain(words);
    expect(error.message).not.toContain("pass-of-alice");
  });

  test("a 401 to a connection without a login says that one is expected", async () => {
    const server = await started({ http: () => ({ status: 401 }) });
    const error = await failure(called(server.port, { thriftTransport: "http", thriftAuth: "none" }));
    expect([error.kind, error.message]).toEqual(["config", "The server expects a login: choose User and password."]);
  });

  test("a redirect is not followed, so the login goes nowhere else", async () => {
    const other = await started({});
    const server = await started({
      http: () => ({ status: 307, headers: { Location: `http://127.0.0.1:${other.port}/cliservice` } }),
    });
    const error = await failure(called(server.port));
    expect(error.message).toContain("which Studio does not follow");
    expect(error.message).not.toContain(String(other.port));
    expect(other.headers).toEqual([]);
  });

  test("a body past 32 MiB is refused", async () => {
    const server = await started({ http: () => ({ status: 200, body: Buffer.alloc(MESSAGE_MAX_BYTES + 1) }) });
    expect((await failure(called(server.port))).message).toContain("larger than 32 MiB");
  });

  test("a body that is no Thrift is malformed", async () => {
    const server = await started({ http: () => ({ status: 200, body: "<html>" }) });
    const body = await called(server.port);
    expect(() => decodeReply(body, "Call", 1)).toThrow(MalformedError);
  });

  test("a stopped call ends at once, and a server nobody runs is named", async () => {
    const server = await started({ answer: () => "hold" });
    const controller = new AbortController();
    const waiting = failure(called(server.port, LOGIN, controller.signal));
    while (server.calls.length === 0) await Bun.sleep(1);
    controller.abort();
    expect((await waiting).kind).toBe("cancelled");
    expect((await failure(called(REFUSED_LOOPBACK_PORT))).message).toContain("Nothing listens on 127.0.0.1:");
  });
});
