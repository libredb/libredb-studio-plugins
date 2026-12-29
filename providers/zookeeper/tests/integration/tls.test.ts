/** TLS over real sockets, against certificates made for this run: what is checked before a sign-in is sent. */
import { beforeAll, expect, test } from "bun:test";
import { connect, createServer, type AddressInfo, type Socket } from "node:net";
import type { TlsSettings } from "@libredb/provider-sdk/calls";
import { loopbackEgress } from "../helpers/egress";
import { after, scripted, until } from "../helpers/line";
import { callContext, openContext, refusalOf, served, SIGN_IN } from "../helpers/served";
import { makeTlsMaterial, type TlsMaterial } from "../helpers/tls-material";
import type { Script } from "../helpers/zookeeper-server";

let material: TlsMaterial;
beforeAll(() => {
  material = makeTlsMaterial();
});

const trusting = (more: Partial<TlsSettings> = {}): TlsSettings => ({
  mode: "verify-full",
  caCert: material.ca,
  ...more,
});

async function opening(script: Script, tls: TlsSettings, connection: Record<string, string | boolean> = {}) {
  const server = await scripted(script);
  const provider = served();
  const open = provider.open(
    openContext(server.port, { connection: { ...SIGN_IN, ...connection }, tls, egress: loopbackEgress() }),
  );
  return { server, provider, open };
}

test("the whole sign-in and the word go over TLS", async () => {
  // A file of authorities often has a line of text before each of them.
  const caCert = `# the authority of this test\n${material.ca}# another\n${material.otherCa}`;
  const { server, provider, open } = await opening({ tls: material.server }, trusting({ caCert }));
  const { handle } = await open;
  expect(server.requests[0]).toMatchObject({ name: "auth" });
  expect([server.connections, server.dialled]).toEqual([1, 2]);
  expect(await provider.health?.(handle, callContext())).toMatchObject({ description: "ZooKeeper 3.10.0" });
  await provider.close(handle, callContext());
});

test("a certificate for another name or of an unknown authority is refused before the sign-in", async () => {
  for (const [tls, host] of [
    [trusting(), "zookeeper.example.com"],
    [trusting({ caCert: material.otherCa }), "localhost"],
    [{ mode: "verify-system" }, "localhost"],
  ] as const) {
    // oxlint-disable-next-line no-await-in-loop -- each server is asked alone.
    const { server, open } = await opening({ tls: material.server }, tls, { host });
    // oxlint-disable-next-line no-await-in-loop -- as above.
    expect(await refusalOf(open)).toMatchObject({
      kind: "connection",
      message: `The certificate of ${host}:${server.port} could not be verified: check Host, and the CA certificate under SSL / TLS.`,
    });
    expect(server.received()).toHaveLength(0);
  }
});

test("the connection is encrypted and not checked where the mode is require", async () => {
  const { server, provider, open } = await opening({ tls: material.server }, { mode: "require" });
  await provider.close((await open).handle, callContext());
  expect(server.connections).toBe(1);
});

test("a client certificate is a sign-in, and a server that asks for one says so where there is none", async () => {
  const { ca, server: own } = material;
  const asking: Script = { tls: { ...own, ca } };
  const certified = await opening(asking, trusting({ clientCert: own.cert, clientKey: own.key }));
  await certified.provider.close((await certified.open).handle, callContext());
  const { server, open } = await opening(asking, trusting());
  expect((await refusalOf(open)).message).toMatch(
    /^The server asks for a client certificate\.|^The server closed the connection/,
  );
  await until(() => server.open === 0);
});

test("a certificate or an authority that is none is refused before the dial", async () => {
  const { server: own, otherCa } = material;
  for (const tls of [
    trusting({ caCert: "no PEM" }),
    trusting({ caCert: "-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n" }),
    trusting({ clientCert: "no PEM", clientKey: own.key }),
    trusting({ clientCert: otherCa, clientKey: own.key }),
  ]) {
    // oxlint-disable-next-line no-await-in-loop -- each server is asked alone.
    const { server, open } = await opening({ tls: own }, tls);
    // oxlint-disable-next-line no-await-in-loop -- as above.
    expect((await refusalOf(open)).kind).toBe("config");
    expect(server.dialled).toBe(0);
  }
});

test("a server that speaks no TLS gets nothing of the sign-in", async () => {
  const { server, open } = await opening({}, trusting());
  const refused = refusalOf(open);
  await until(() => server.received().length > 0);
  server.drop();
  expect(await refused).toEqual({
    kind: "connection",
    message: "The server does not speak TLS on this port. Its secureClientPort does.",
  });
  expect(server.received().toString("latin1")).not.toContain(SIGN_IN.password);
});

test("a write whose answer is broken below TLS may have been carried out, and is sent once", async () => {
  for (const record of [
    Buffer.from("HTTP/1.1 502 Bad Gateway\r\n\r\n"),
    Buffer.from([0x15, 3, 3, 0, 2, 2, 80]),
    Buffer.from([0x17, 3, 3, 0, 32, ...Array<number>(32).fill(7)]),
    Buffer.from([0x17, 3, 3, 0xff, 0xff, ...Array<number>(64).fill(7)]),
  ]) {
    const sockets: Socket[] = [];
    let client: Socket | undefined;
    // oxlint-disable-next-line no-await-in-loop -- one broken record after another.
    const server = await scripted({
      tls: material.server,
      answers: ({ name }) => {
        if (name !== "setData") return "usual";
        client?.write(record);
        return "silent";
      },
    });
    const relay = createServer((from) => {
      const to = connect(server.port, "127.0.0.1");
      // The first connection carries the session, and one behind it asks the server for its version.
      client ??= from;
      sockets.push(from, to);
      for (const each of [from, to]) each.on("error", () => undefined);
      from.pipe(to).pipe(from);
    });
    after(async () => {
      for (const each of sockets) each.destroy();
      relay.close();
    });
    // oxlint-disable-next-line no-await-in-loop -- as above.
    await new Promise<void>((resolve) => relay.listen(0, "127.0.0.1", resolve));
    const { port } = relay.address() as AddressInfo;
    const provider = served();
    const context = openContext(port, { connection: SIGN_IN, tls: trusting(), egress: loopbackEgress() });
    // oxlint-disable-next-line no-await-in-loop -- as above.
    const { handle } = await provider.open(context);
    const request = { statement: "set /a x", page: { limit: 10, offset: 0 } };
    // oxlint-disable-next-line no-await-in-loop -- as above.
    const { kind, message } = await refusalOf(provider.console?.execute?.(handle, request, callContext()));
    expect(kind).toBe("connection");
    expect(message).toEndWith("The write may have been carried out: read the node before you send it again.");
    expect(server.names().filter((name) => name === "setData")).toHaveLength(1);
    // oxlint-disable-next-line no-await-in-loop -- as above.
    await provider.close(handle, callContext());
  }
});
