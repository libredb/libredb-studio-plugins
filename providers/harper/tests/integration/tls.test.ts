/**
 * TLS against a real socket: a certificate that is not trusted ends the read, nothing falls back to plain HTTP, and
 * the failure says what to change.
 */
import { connect, createServer, type AddressInfo, type Socket } from "node:net";
import { afterEach, describe, expect, test } from "bun:test";
import type { TlsSettings } from "@libredb/provider-sdk/calls";
import { createClient } from "../../src/client";
import { readConnectionOptions } from "../../src/connection-options";
import { HarperError } from "../../src/errors";
import { HEALTH, readText } from "../../src/texts";
import { SIGN_IN } from "../helpers/credentials";
import { loopbackEgress } from "../helpers/egress";
import { type FakeServer, fakeServer } from "../helpers/fake-server";
import { makeTlsMaterial } from "../helpers/tls-material";

const MATERIAL = makeTlsMaterial();
const servers: FakeServer[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

async function read(server: FakeServer, tls: TlsSettings, host = "localhost"): Promise<unknown> {
  servers.push(server);
  const connection = { host, port: server.port, ...SIGN_IN, allowInsecureAuth: true };
  const client = createClient(readConnectionOptions({ connection: connection as never, tls }), loopbackEgress(), false);
  try {
    const bounds = { signal: new AbortController().signal, timeoutMs: 5_000 };
    return await client.send({ ask: "sql", statement: HEALTH, writes: false }, bounds);
  } finally {
    client.close();
  }
}

async function refusal(work: Promise<unknown>): Promise<string> {
  const error = await work.then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  expect(error).toBeInstanceOf(HarperError);
  expect((error as HarperError).kind).toBe("connection");
  return (error as Error).message;
}

const overTls = () => fakeServer({ tls: MATERIAL.server });

describe("a server with TLS", () => {
  test("is read when its authority is given", async () => {
    for (const mode of ["verify-ca", "verify-full"] as const) {
      // oxlint-disable-next-line no-await-in-loop -- one server at a time, so a failure names its mode.
      expect(await read(await overTls(), { mode, caCert: MATERIAL.ca })).toBe('[{"1":1}]');
    }
  });

  test("is read without a check under require", async () => {
    expect(await read(await overTls(), { mode: "require" })).toBe('[{"1":1}]');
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
    expect(await refusal(read(server, { mode: "verify-full", caCert: MATERIAL.ca }, "harper.example"))).toContain(
      "ERR_TLS_CERT_ALTNAME_INVALID",
    );
    expect(server.requests).toEqual([]);
  });

  test("is not read in the clear", async () => {
    // Node's own TLS server ends the connection; and so does Harper's.
    const server = await overTls();
    await refusal(read(server, { mode: "disable" }));
    expect(server.requests).toEqual([]);
  });
});

test("a server without TLS is never read in the clear after TLS failed", async () => {
  const server = await fakeServer();
  await refusal(read(server, { mode: "require" }));
  expect(server.requests).toEqual([]);
});

test("a record that cannot be read behind a write that arrived leaves open what became of it", async () => {
  const server = await fakeServer({ tls: MATERIAL.server, operations: { sql: () => void broken?.write("no record") } });
  servers.push(server);
  let broken: Socket | undefined;
  // Between the client and the server, so that what stands behind the handshake can be broken.
  const relay = createServer((client) => {
    broken = client;
    const far = connect(server.port, "127.0.0.1");
    client.pipe(far).pipe(client);
    for (const socket of [client, far]) socket.on("error", () => undefined);
  });
  await new Promise<void>((resolve) => relay.listen(0, "127.0.0.1", resolve));
  const { port } = relay.address() as AddressInfo;
  const connection = { host: "localhost", port, ...SIGN_IN };
  const tls: TlsSettings = { mode: "verify-full", caCert: MATERIAL.ca };
  const client = createClient(readConnectionOptions({ connection: connection as never, tls }), loopbackEgress(), false);
  const { statement } = readText("DELETE FROM shop.dog");
  const bounds = { signal: new AbortController().signal, timeoutMs: 5_000 };
  const said = await refusal(client.send({ ask: "sql", statement, writes: true }, bounds));
  client.close();
  relay.close();
  expect(server.sent()).toEqual(["DELETE FROM shop.dog"]);
  expect(said).toEndWith("Harper may have carried it out. Look before you run it again.");
});
