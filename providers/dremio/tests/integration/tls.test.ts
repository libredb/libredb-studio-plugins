/**
 * TLS against a real socket: a certificate that is not trusted ends the request, nothing falls back to plain HTTP, the
 * failure says what to change, and through a tunnel the server is asked by the name it knows itself by.
 */
import { afterEach, describe, expect, test } from "bun:test";
import type { TlsSettings, TunnelFarEnd } from "@libredb/provider-sdk/calls";
import { createClient } from "../../src/client";
import { readConnectionOptions } from "../../src/connection-options";
import { TIMES } from "../../src/wait";
import { PASSWORD_FIELDS } from "../helpers/credentials";
import { loopbackEgress } from "../helpers/egress";
import { type FakeDremio, fakeDremio } from "../helpers/fake-dremio";
import { refusal } from "../helpers/statements";
import { makeTlsMaterial } from "../helpers/tls-material";

const MATERIAL = makeTlsMaterial();
const servers: FakeDremio[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
});
async function overTls(): Promise<FakeDremio> {
  const server = await fakeDremio({ tls: MATERIAL.server });
  servers.push(server);
  return server;
}

async function read(server: FakeDremio, tls: TlsSettings, host = "localhost", tunnelFarEnd?: TunnelFarEnd) {
  const options = readConnectionOptions({
    connection: { ...PASSWORD_FIELDS, host, port: server.port, allowInsecureAuth: true },
    tls,
    tunnelFarEnd,
  });
  const client = createClient({ options, egress: loopbackEgress(), times: { ...TIMES, repeatPausesMs: [1] } });
  try {
    const bounds = { signal: new AbortController().signal, deadline: Date.now() + 5_000 };
    return (await client.send({ operation: "top" }, bounds)).body;
  } finally {
    await client.close();
  }
}

describe("a server with TLS", () => {
  test.each([
    { mode: "verify-ca", caCert: MATERIAL.ca },
    { mode: "verify-full", caCert: MATERIAL.ca },
    { mode: "require" },
  ] as const)("is read where its authority is given, or none is asked for: $mode", async (tls) => {
    const server = await overTls();
    expect(await read(server, tls)).toEqual({ data: [] });
    expect(server.asked()).toEqual(["login", "top", "logout"]);
  });

  test("is read through a tunnel by its own name and port", async () => {
    const server = await overTls();
    const farEnd = { host: "localhost", port: 9047 };
    expect(await read(server, { mode: "verify-full", caCert: MATERIAL.ca }, "127.0.0.1", farEnd)).toEqual({ data: [] });
    expect(new Set(server.requests.map(({ headers }) => headers.host))).toEqual(new Set(["localhost:9047"]));
  });

  test.each([
    ["an authority the machine does not know", { mode: "verify-system" }],
    ["another authority", { mode: "verify-full", caCert: MATERIAL.otherCa }],
  ] as const)("is not read for %s, and no request arrives", async (_what, tls) => {
    const server = await overTls();
    const { kind, message } = await refusal(read(server, tls));
    expect([kind, message]).toEqual(["connection", expect.stringContaining("under SSL / TLS")]);
    expect(server.requests).toEqual([]);
  });

  test("is not read where the certificate names another host", async () => {
    const server = await overTls();
    const other = read(server, { mode: "verify-full", caCert: MATERIAL.ca }, "dremio.example.org");
    expect((await refusal(other)).message).toContain("the certificate names the host");
    expect(server.requests).toEqual([]);
  });

  test("is not read in the clear", async () => {
    expect((await refusal(read(await overTls(), { mode: "disable" }))).kind).toBe("connection");
  });
});

test("a server without TLS is never read in the clear after TLS failed", async () => {
  const server = await fakeDremio();
  servers.push(server);
  expect((await refusal(read(server, { mode: "require" }))).kind).toBe("connection");
  expect(server.requests).toEqual([]);
});
