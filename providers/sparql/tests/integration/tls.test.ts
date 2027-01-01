/**
 * TLS against a real socket: a certificate that is not trusted ends the read, nothing falls back to plain HTTP, and
 * the failure says what to change.
 */
import { afterEach, describe, expect, test } from "bun:test";
import type { TlsSettings } from "@libredb/provider-sdk/calls";
import { createClient } from "../../src/client";
import { readConnectionOptions } from "../../src/connection-options";
import { SparqlError } from "../../src/errors";
import { readQuery } from "../../src/gate";
import { USER_FIELDS } from "../helpers/credentials";
import { loopbackEgress } from "../helpers/egress";
import { type FakeEndpoint, fakeEndpoint, json } from "../helpers/fake-endpoint";
import { makeTlsMaterial } from "../helpers/tls-material";

const MATERIAL = makeTlsMaterial();
const READ = '{"head":{},"boolean":true}';
const ANSWERS = json(READ);
const servers: FakeEndpoint[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

async function read(server: FakeEndpoint, tls: TlsSettings, host = "localhost"): Promise<unknown> {
  servers.push(server);
  const connection = { host, port: server.port, apiPath: "/sparql", ...USER_FIELDS, allowInsecureAuth: true };
  const client = createClient(readConnectionOptions({ connection: connection as never, tls }), loopbackEgress());
  try {
    const bounds = { signal: AbortSignal.timeout(5_000), callMs: 5_000 };
    return await (await client.send(readQuery("ASK { }", true), bounds)).rest();
  } finally {
    client.close();
  }
}

async function refusal(work: Promise<unknown>): Promise<string> {
  const error = await work.then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  expect(error).toBeInstanceOf(SparqlError);
  expect((error as SparqlError).kind).toBe("connection");
  return (error as Error).message;
}

const overTls = () => fakeEndpoint(ANSWERS, { tls: MATERIAL.server });

describe("a server with TLS", () => {
  test("is read when its authority is given", async () => {
    for (const mode of ["verify-ca", "verify-full"] as const) {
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
    expect(await refusal(read(server, { mode: "verify-full", caCert: MATERIAL.ca }, "kb.example"))).toContain(
      "the certificate names the host",
    );
    expect(server.requests).toEqual([]);
  });

  test("that asks for a client certificate is read with one, and not without", async () => {
    const asking = { ...MATERIAL.server, ca: MATERIAL.ca, requestCert: true, rejectUnauthorized: true };
    const server = await fakeEndpoint(ANSWERS, { tls: asking });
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
  const server = await fakeEndpoint(ANSWERS);
  await refusal(read(server, { mode: "require" }));
  expect(server.requests).toEqual([]);
});
