/**
 * TLS against a real socket: a certificate that is not trusted ends the open, a certificate that is asked for is told,
 * nothing falls back to plain HTTP, and the failure says what to change.
 */
import { describe, expect, test } from "bun:test";
import type { TlsSettings } from "@libredb/provider-sdk/calls";
import type { HBaseServer, ServerTls } from "../helpers/hbase-server";
import { loopbackEgress } from "../helpers/egress";
import { callContext, openContext, refusalOf, served } from "../helpers/served";
import { startServer } from "../helpers/session";
import { makeTlsMaterial } from "../helpers/tls-material";

const MATERIAL = makeTlsMaterial();
const TRUSTED = { mode: "verify-full", caCert: MATERIAL.ca } as const;
const serving = (tls?: ServerTls): Promise<HBaseServer> => startServer(tls);

async function open(server: HBaseServer, tls: TlsSettings, host = "localhost"): Promise<string | undefined> {
  const provider = served();
  const context = openContext(server.port, { tls, connection: { host }, egress: loopbackEgress() });
  const { handle, serverVersion } = await provider.open(context);
  await provider.close(handle, callContext());
  return serverVersion;
}

describe("a server with TLS", () => {
  test("is read when its authority is given, and without a check under require", async () => {
    for (const tls of [TRUSTED, { ...TRUSTED, mode: "verify-ca" }, { mode: "require" }] as const) {
      // oxlint-disable-next-line no-await-in-loop -- one server at a time, so a failure names its mode.
      expect(await open(await serving(MATERIAL.server), tls)).toBe("2.6.7");
    }
  });

  test.each([
    ["an authority the machine does not know", { mode: "verify-system" }, "localhost"],
    ["another authority", { mode: "verify-full", caCert: MATERIAL.otherCa }, "localhost"],
    ["a certificate of another host", TRUSTED, "hbase.example"],
  ] as const)("ends the open for %s, and no request arrives", async (_, tls, host) => {
    const server = await serving(MATERIAL.server);
    const { kind, message } = await refusalOf(open(server, tls, host));
    expect([kind, message]).toEqual([
      "connection",
      expect.stringContaining("The server's certificate could not be verified"),
    ]);
    expect(server.requests).toEqual([]);
  });

  test("that asks for a client certificate is told so, and takes one", async () => {
    const asking = { ...MATERIAL.server, ca: MATERIAL.ca, requestCert: true, rejectUnauthorized: true };
    const server = await serving(asking);
    expect(await refusalOf(open(server, TRUSTED))).toEqual({
      kind: "authentication",
      message: "The server asks for a client certificate. Give one under SSL / TLS.",
    });
    expect(server.requests).toEqual([]);
    const { cert, key } = MATERIAL.client;
    expect(await open(server, { ...TRUSTED, clientCert: cert, clientKey: key })).toBe("2.6.7");
  });
});

test("a server without TLS is never read in the clear after TLS failed", async () => {
  const server = await serving();
  expect((await refusalOf(open(server, { mode: "require" }))).message).toStartWith("The server does not speak TLS");
  expect(server.requests).toEqual([]);
});
