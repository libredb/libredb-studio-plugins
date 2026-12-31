/**
 * TLS against a real socket: a certificate that is not trusted ends the open, a certificate that is asked for is told,
 * nothing falls back to plain HTTP, and the failure says what to change.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { connect, createServer, type AddressInfo, type Socket } from "node:net";
import type { TlsSettings } from "@libredb/provider-sdk/calls";
import { type ConsulServer, consulServer } from "../helpers/consul-server";
import { loopbackEgress } from "../helpers/egress";
import { callContext, openContext, refusalOf, served } from "../helpers/served";
import { makeTlsMaterial } from "../helpers/tls-material";

const MATERIAL = makeTlsMaterial();
const TRUSTED = { mode: "verify-full", caCert: MATERIAL.ca } as const;
const servers: ConsulServer[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

async function serving(tls?: Parameters<typeof consulServer>[0]): Promise<ConsulServer> {
  const server = await consulServer(tls);
  servers.push(server);
  return server;
}

async function open(server: ConsulServer, tls: TlsSettings, host = "localhost"): Promise<string | undefined> {
  const provider = served();
  const context = openContext(server.port, { tls, connection: { host }, egress: loopbackEgress() });
  const { handle, serverVersion } = await provider.open(context);
  await provider.close(handle, callContext());
  return serverVersion;
}

describe("an agent with TLS", () => {
  test("is read when its authority is given, and without a check under require", async () => {
    for (const tls of [TRUSTED, { ...TRUSTED, mode: "verify-ca" }, { mode: "require" }] as const) {
      // oxlint-disable-next-line no-await-in-loop -- one server at a time, so a failure names its mode.
      expect(await open(await serving(MATERIAL.server), tls)).toBe("2.1.1");
    }
  });

  test.each([
    ["an authority the machine does not know", { mode: "verify-system" }, "localhost"],
    ["another authority", { mode: "verify-full", caCert: MATERIAL.otherCa }, "localhost"],
    ["a certificate of another host", TRUSTED, "consul.example"],
  ] as const)("ends the open for %s, and no request arrives", async (_, tls, host) => {
    const server = await serving(MATERIAL.server);
    const { kind, message } = await refusalOf(open(server, tls, host));
    expect([kind, message]).toEqual([
      "connection",
      expect.stringContaining("The agent's certificate could not be verified"),
    ]);
    expect(server.requests).toEqual([]);
  });

  test("that asks for a client certificate is told so, and takes one", async () => {
    const asking = { ...MATERIAL.server, ca: MATERIAL.ca, requestCert: true, rejectUnauthorized: true };
    const server = await serving(asking);
    expect(await refusalOf(open(server, TRUSTED))).toEqual({
      kind: "authentication",
      message: "The agent asks for a client certificate (verify_incoming). Give one under SSL / TLS.",
    });
    expect(server.requests).toEqual([]);
    const { cert, key } = MATERIAL.client;
    expect(await open(server, { ...TRUSTED, clientCert: cert, clientKey: key })).toBe("2.1.1");
  });
});

test("a server without TLS is never read in the clear after TLS failed", async () => {
  const server = await serving();
  expect((await refusalOf(open(server, { mode: "require" }))).message).toStartWith("The agent does not speak TLS");
  expect(server.requests).toEqual([]);
});

describe("a write whose answer is broken below TLS", () => {
  const RECORDS: readonly (readonly [string, Buffer])[] = [
    ["text in the clear", Buffer.from("HTTP/1.1 502 Bad Gateway\r\n\r\n")],
    ["an alert in the clear", Buffer.from([0x15, 3, 3, 0, 2, 2, 80])],
    ["a record of another key", Buffer.from([0x17, 3, 3, 0, 32, ...Array<number>(32).fill(7)])],
    ["a record over the longest", Buffer.from([0x17, 3, 3, 0xff, 0xff, ...Array<number>(64).fill(7)])],
  ];

  test.each(RECORDS)("by %s may have been carried out, and is sent once", async (_name, record) => {
    const server = await serving(MATERIAL.server);
    const sockets: Socket[] = [];
    let client: Socket | undefined;
    const relay = createServer((from) => {
      const to = connect(server.port, "127.0.0.1");
      client = from;
      sockets.push(from, to);
      for (const each of [from, to]) each.on("error", () => undefined);
      from.pipe(to).pipe(from);
    });
    await new Promise<void>((resolve) => relay.listen(0, "127.0.0.1", resolve));
    const { port } = relay.address() as AddressInfo;
    const provider = served();
    const context = openContext(port, { tls: TRUSTED, connection: { host: "localhost" }, egress: loopbackEgress() });
    const { handle } = await provider.open(context);
    try {
      server.take = () => {
        client?.write(record);
        return null;
      };
      const statements = ["kv put a 1", "kv delete a", "kv delete -recurse a"];
      for (const [at, statement] of statements.entries()) {
        const request = { statement, page: { limit: 500, offset: 0 } };
        // oxlint-disable-next-line no-await-in-loop -- one write at a time, so the count is of each.
        const { kind, message } = await refusalOf(provider.console!.execute!(handle, request, callContext()));
        expect(kind).toBe("connection");
        expect(message).toEndWith("The write may have been carried out. Read the keys before you send it again.");
        expect(server.writes()).toBe(at + 1);
      }
    } finally {
      await provider.close(handle, callContext());
      for (const each of sockets) each.destroy();
      relay.close();
    }
  });
});
