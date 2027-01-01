/**
 * TLS against a real socket: a certificate that is not trusted ends the read, nothing falls back to plain HTTP, and
 * the failure says what to change.
 */
import { afterEach, describe, expect, test } from "bun:test";
import type { TlsSettings } from "@libredb/provider-sdk/calls";
import { createClient } from "../../src/client";
import { readConnectionOptions } from "../../src/connection-options";
import { VictoriaLogsError } from "../../src/errors";
import { USER_FIELDS } from "../helpers/credentials";
import { loopbackEgress } from "../helpers/egress";
import { type FakeServer, fakeServer, list } from "../helpers/fake-server";
import { makeTlsMaterial } from "../helpers/tls-material";

const MATERIAL = makeTlsMaterial();
const ANSWERS = { fields: list("t") };
const READ = { values: [{ value: "t", hits: 1 }] };
const servers: FakeServer[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

async function read(server: FakeServer, tls: TlsSettings, host = "localhost"): Promise<unknown> {
  servers.push(server);
  const connection = { host, port: server.port, ...USER_FIELDS, allowInsecureAuth: true };
  const client = createClient(readConnectionOptions({ connection: connection as never, tls }), loopbackEgress());
  try {
    const bounds = { signal: new AbortController().signal, timeoutMs: 5_000 };
    return (await client.send({ route: "fields", params: { query: "*" } }, bounds)).data;
  } finally {
    client.close();
  }
}

async function refusal(work: Promise<unknown>): Promise<string> {
  const error = await work.then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  expect(error).toBeInstanceOf(VictoriaLogsError);
  expect((error as VictoriaLogsError).kind).toBe("connection");
  return (error as Error).message;
}

const overTls = () => fakeServer(ANSWERS, { tls: MATERIAL.server });

describe("a server with TLS", () => {
  test("is read when its authority is given", async () => {
    for (const mode of ["verify-ca", "verify-full"] as const) {
      // oxlint-disable-next-line no-await-in-loop -- one server at a time, so a failure names its mode.
      expect(await read(await overTls(), { mode, caCert: MATERIAL.ca })).toEqual(READ);
    }
  });

  test("is read without a check under require", async () => {
    expect(await read(await overTls(), { mode: "require" })).toEqual(READ);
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
    expect(await refusal(read(server, { mode: "verify-full", caCert: MATERIAL.ca }, "logs.example"))).toContain(
      "the certificate names the host",
    );
    expect(server.requests).toEqual([]);
  });

  test("that asks for a client certificate is read with one, and not without", async () => {
    const asking = { ...MATERIAL.server, ca: MATERIAL.ca, requestCert: true, rejectUnauthorized: true };
    const server = await fakeServer(ANSWERS, { tls: asking });
    const trusted = { mode: "verify-full", caCert: MATERIAL.ca } as const;
    await refusal(read(server, trusted));
    expect(server.requests).toEqual([]);
    const { cert, key } = MATERIAL.client;
    expect(await read(server, { ...trusted, clientCert: cert, clientKey: key })).toEqual(READ);
  });

  test("answers plain HTTP with a sentence about the address", async () => {
    await refusal(read(await overTls(), { mode: "disable" }));
  });
});

test("a server without TLS is never read in the clear after TLS failed", async () => {
  const server = await fakeServer(ANSWERS);
  await refusal(read(server, { mode: "require" }));
  expect(server.requests).toEqual([]);
});
