/**
 * TLS against a real socket: a certificate that is not trusted ends the read, nothing falls back to plain HTTP, and
 * the failure says what to change.
 */
import { afterEach, describe, expect, test } from "bun:test";
import type { TlsSettings } from "@libredb/provider-sdk/calls";
import { createClient } from "../../src/client";
import { readConnectionOptions } from "../../src/connection-options";
import { RqliteError } from "../../src/errors";
import { statementOf } from "../../src/texts";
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
    return (await client.send({ route: "read", statements: [statementOf("SELECT 1")] }, bounds)).outcomes;
  } finally {
    client.close();
  }
}

async function refusal(work: Promise<unknown>): Promise<string> {
  const error = await work.then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  expect(error).toBeInstanceOf(RqliteError);
  expect((error as RqliteError).kind).toBe("connection");
  return (error as Error).message;
}

const overTls = () => fakeServer({ tls: MATERIAL.server });

describe("a server with TLS", () => {
  test("is read when its authority is given", async () => {
    for (const mode of ["verify-ca", "verify-full"] as const) {
      // oxlint-disable-next-line no-await-in-loop -- one server at a time, so a failure names its mode.
      expect(await read(await overTls(), { mode, caCert: MATERIAL.ca })).toMatchObject([{ values: [[1]] }]);
    }
  });

  test("is read without a check under require", async () => {
    expect(await read(await overTls(), { mode: "require" })).toMatchObject([{ values: [[1]] }]);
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
    expect(await refusal(read(server, { mode: "verify-full", caCert: MATERIAL.ca }, "rqlite.example"))).toContain(
      "ERR_TLS_CERT_ALTNAME_INVALID",
    );
    expect(server.requests).toEqual([]);
  });

  test("is not read in the clear", async () => {
    // Node's own TLS server ends the connection; rqlite's says why (opening.test.ts).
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
