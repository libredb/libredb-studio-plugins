/**
 * TLS against a real socket: a certificate that is not trusted ends the request, nothing falls back to plain HTTP, the
 * failure says what to change, and a client certificate is what the server is told who asks by.
 */
import { describe, expect, test } from "bun:test";
import type { TLSSocket } from "node:tls";
import type { TlsSettings } from "@libredb/provider-sdk/calls";
import { createClient } from "../../src/client";
import { readConnectionOptions } from "../../src/connection-options";
import { after, failureOf } from "../helpers/client";
import { SIGN_IN } from "../helpers/credentials";
import { loopbackEgress } from "../helpers/egress";
import { type FakeOptions, type FakePulsar, fakePulsar } from "../helpers/pulsar-server";
import { makeTlsMaterial } from "../helpers/tls-material";

const MATERIAL = makeTlsMaterial();

async function start(options: FakeOptions = {}): Promise<FakePulsar> {
  const server = await fakePulsar(options);
  after(() => server.close());
  return server;
}
const overTls = (more: object = {}, onSecure?: (socket: TLSSocket) => void) =>
  start({ tls: { ...MATERIAL.server, ...more }, ...(onSecure === undefined ? {} : { onSecure }) });

function read(server: FakePulsar, tls: TlsSettings, connection: object = SIGN_IN, host = "localhost") {
  const options = readConnectionOptions({ connection: { host, port: server.port, ...connection } as never, tls });
  const client = createClient(options, loopbackEgress());
  after(() => client.close());
  return client.reader(new AbortController().signal, () => 5_000).read({ name: "version" });
}

async function refusal(work: Promise<unknown>): Promise<string> {
  const { kind, message } = await failureOf(work);
  expect(kind).toBe("connection");
  return message;
}

describe("a server with TLS", () => {
  test("is read when its authority is given, and without a check under require", async () => {
    const server = await overTls();
    for (const tls of [
      { mode: "verify-ca", caCert: MATERIAL.ca },
      { mode: "verify-full", caCert: MATERIAL.ca },
      { mode: "require" },
    ] as const) {
      // oxlint-disable-next-line no-await-in-loop -- one after another, so a failure names its mode.
      expect(await read(server, tls), tls.mode).toBe("5.0.2");
    }
  });

  test.each([
    ["an authority the machine does not know", { mode: "verify-system" }],
    ["another authority", { mode: "verify-full", caCert: MATERIAL.otherCa }],
  ] as const)("ends the request for %s, and none arrives", async (_what, tls) => {
    const server = await overTls();
    expect(await refusal(read(server, tls))).toContain("under SSL / TLS");
    expect(server.requests).toEqual([]);
  });

  test("ends the request when the certificate names another host", async () => {
    const server = await overTls();
    const tls = { mode: "verify-full", caCert: MATERIAL.ca } as const;
    expect(await refusal(read(server, tls, SIGN_IN, "pulsar.example"))).toContain("the certificate names the host");
    expect(server.requests).toEqual([]);
  });

  test("is told who asks by the client's certificate, with no header beside it", async () => {
    const names: unknown[] = [];
    const server = await overTls({ ca: MATERIAL.ca, requestCert: true }, (socket) =>
      names.push(socket.getPeerCertificate().subject?.CN),
    );
    const { cert: clientCert, key: clientKey } = MATERIAL.client;
    const tls = { mode: "verify-full", caCert: MATERIAL.ca, clientCert, clientKey } as const;
    expect(await read(server, tls, {})).toBe("5.0.2");
    expect(names).toEqual(["reader"]);
    expect(server.requests[0]?.headers.authorization).toBeUndefined();
  });
});

test("nothing is sent in the clear after TLS failed", async () => {
  const server = await start();
  await refusal(read(server, { mode: "require" }));
  expect(server.requests).toEqual([]);
});
