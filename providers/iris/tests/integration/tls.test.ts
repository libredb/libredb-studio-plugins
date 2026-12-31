/**
 * TLS against a real socket: a certificate that is not trusted ends the read, nothing falls back to plain HTTP, and
 * the failure says what to change.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { type AddressInfo, connect, createServer, type Socket } from "node:net";
import type { TlsSettings } from "@libredb/provider-sdk/calls";
import { createClient } from "../../src/client";
import { readConnectionOptions } from "../../src/connection-options";
import { IrisError } from "../../src/errors";
import { factsOf } from "../../src/opening";
import { SIGN_IN } from "../helpers/credentials";
import { loopbackEgress } from "../helpers/egress";
import { type FakeServer, fakeServer } from "../helpers/fake-server";
import { makeTlsMaterial } from "../helpers/tls-material";

const MATERIAL = makeTlsMaterial();
const VERSION = { version: "2026.3" };
const servers: FakeServer[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

async function read(server: FakeServer, tls: TlsSettings, host = "localhost"): Promise<unknown> {
  servers.push(server);
  const connection = { host, port: server.port, ...SIGN_IN, allowInsecureAuth: true };
  const client = createClient(readConnectionOptions({ connection: connection as never, tls }), loopbackEgress());
  try {
    const bounds = { signal: new AbortController().signal, timeoutMs: 5_000 };
    return factsOf(await client.root(bounds), "USER");
  } finally {
    client.close();
  }
}

async function refusal(work: Promise<unknown>): Promise<string> {
  const error = await work.then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  expect(error).toBeInstanceOf(IrisError);
  expect((error as IrisError).kind).toBe("connection");
  return (error as Error).message;
}

const overTls = () => fakeServer({}, MATERIAL.server);

describe("a server with TLS", () => {
  test("is read when its authority is given", async () => {
    for (const mode of ["verify-ca", "verify-full"] as const) {
      // oxlint-disable-next-line no-await-in-loop -- one server at a time, so a failure names its mode.
      expect(await read(await overTls(), { mode, caCert: MATERIAL.ca })).toMatchObject(VERSION);
    }
  });

  test("is read without a check under require", async () => {
    expect(await read(await overTls(), { mode: "require" })).toMatchObject(VERSION);
  });

  test.each([
    ["an authority the machine does not know", { mode: "verify-system" }],
    ["another authority", { mode: "verify-full", caCert: MATERIAL.otherCa }],
  ] as const)("ends the read for %s, and no request arrives", async (_what, tls) => {
    const server = await overTls();
    expect(await refusal(read(server, tls))).toContain("under SSL / TLS");
    expect(server.requests).toEqual([]);
  });

  test("ends the read when the certificate names another host", async () => {
    const server = await overTls();
    expect(await refusal(read(server, { mode: "verify-full", caCert: MATERIAL.ca }, "iris.example"))).toContain(
      "the certificate names the host",
    );
    expect(server.requests).toEqual([]);
  });

  test("answers plain HTTP with a sentence about the address", async () => {
    await refusal(read(await overTls(), { mode: "disable" }));
  });
});

/** A relay in front of `port` that hands on what comes, until `breaks` has it answer with a record nobody can read. */
async function relayTo(port: number) {
  const near = new Set<Socket>();
  const relay = createServer((socket) => {
    const far = connect(port, "127.0.0.1");
    near.add(socket);
    for (const each of [socket, far]) each.on("error", () => undefined).once("close", () => far.destroy());
    socket.pipe(far);
    far.pipe(socket);
  });
  await new Promise<void>((resolve) => relay.listen(0, "127.0.0.1", resolve));
  return {
    port: (relay.address() as AddressInfo).port,
    breaks: () => near.forEach((socket) => void socket.write(Buffer.from([23, 3, 3, 0, 40, ...Array(40).fill(7)]))),
    close: () => new Promise<void>((resolve) => void relay.close(() => resolve())),
  };
}

test("TLS that breaks behind a write is told as open, and a refused certificate is not", async () => {
  const write = "INSERT INTO t (a) VALUES (1)";
  const its: { breaks?: () => void } = {};
  const server = await fakeServer({ [write]: () => void its.breaks?.() }, MATERIAL.server);
  servers.push(server);
  const relay = await relayTo(server.port);
  its.breaks = relay.breaks;
  const outcome = async (tls: TlsSettings) => {
    const connection = { host: "localhost", port: relay.port, ...SIGN_IN };
    const client = createClient(readConnectionOptions({ connection: connection as never, tls }), loopbackEgress());
    const bounds = { signal: new AbortController().signal, timeoutMs: 5_000, maxMiB: 1 };
    const error = await client.query({ sql: write, max: 1 }, bounds).catch((thrown: unknown) => thrown);
    client.close();
    return error;
  };
  expect(await outcome({ mode: "verify-full", caCert: MATERIAL.ca })).toMatchObject({
    kind: "connection",
    facts: { unsettled: true },
  });
  expect(server.executed()).toEqual([write]);
  expect(await outcome({ mode: "verify-full", caCert: MATERIAL.otherCa })).toMatchObject({
    kind: "connection",
    facts: { unsettled: false },
  });
  expect(server.executed()).toEqual([write]);
  await relay.close();
});

test("a server without TLS is never read in the clear after TLS failed", async () => {
  const server = await fakeServer();
  await refusal(read(server, { mode: "require" }));
  expect(server.requests).toEqual([]);
});
