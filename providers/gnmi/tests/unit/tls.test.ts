/** TLS against a real server of this process: what each mode accepts, mutual TLS, and that nothing falls back. */
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { createServer, type Server as TcpServer } from "node:net";
import { ServerCredentials } from "@grpc/grpc-js";
import type { OpenContext, SocketEgress } from "@libredb/provider-sdk/calls";
import { loopbackEgress } from "../helpers/egress";
import { startTarget, stopTargets } from "../helpers/fake-target";
import { impl, openContext, refusalOf, rejection } from "../helpers/served";
import { makeTlsMaterial, type TlsMaterial } from "../helpers/tls-material";

let material: TlsMaterial;
beforeAll(() => {
  material = makeTlsMaterial();
});
afterAll(() => material.remove());
afterEach(stopTargets);

const serverSide = (clientCertificate: boolean, server = "server"): ServerCredentials =>
  ServerCredentials.createSsl(
    Buffer.from(material.pem("ca.crt")),
    [
      {
        private_key: Buffer.from(material.pem(`${server}.key`)),
        cert_chain: Buffer.from(material.pem(`${server}.crt`)),
      },
    ],
    clientCertificate,
  );

type Tls = OpenContext["tls"];
const open = (port: number, host: string, tls: Tls, socketEgress: SocketEgress = loopbackEgress()) =>
  impl.open(
    openContext(
      { host, port, user: "reader", password: "s3cret-Pass" },
      { socketEgress, ...(tls === undefined ? {} : { tls }) },
    ),
  );
const refused = async (...args: Parameters<typeof open>) => refusalOf(await rejection(open(...args)));

describe("a target with TLS", () => {
  test("opens with its CA, by its name and by its address, and reads", async () => {
    const { port, received } = await startTarget({ credentials: serverSide(false) });
    const tls = { mode: "verify-full", caCert: material.pem("ca.crt") } as const;
    expect((await open(port, "gnmi.test", tls)).handle.credential).toBe("accepted");
    expect((await open(port, "127.0.0.1", tls)).handle.credential).toBe("accepted");
    expect(received).toHaveLength(4);
  });

  test("is refused by another CA, by another name and by the system's roots, and is sent nothing", async () => {
    const { port, received } = await startTarget({ credentials: serverSide(false) });
    const caCert = material.pem("ca.crt");
    const cases = [
      ["gnmi.test", { mode: "verify-full", caCert: material.pem("other-ca.crt") }, "not signed by an authority"],
      ["switch.test", { mode: "verify-full", caCert }, "is for another name"],
      ["gnmi.test", { mode: "verify-system" }, "not signed by an authority"],
    ] as const;
    for (const [host, tls, words] of cases) {
      // oxlint-disable-next-line no-await-in-loop -- each open is its own handshake, one after another.
      const { kind, message } = await refused(port, host, tls);
      expect(kind).toBe("connection");
      expect(message).toContain(words);
      expect(message).toContain(`${host}:${port}`);
    }
    expect(received).toEqual([]);
  });

  test("whose certificate is for another address is refused by address", async () => {
    const { port, received } = await startTarget({ credentials: serverSide(false, "elsewhere") });
    const { message } = await refused(port, "127.0.0.1", { mode: "verify-full", caCert: material.pem("ca.crt") });
    expect(message).toContain("is for another name");
    expect(received).toEqual([]);
  });

  test("opens unchecked in the mode require", async () => {
    const { port } = await startTarget({ credentials: serverSide(false) });
    const { handle } = await open(port, "switch.test", { mode: "require" });
    expect(handle.options.tls?.verify).toBe(false);
  });

  test("that asks for a client certificate opens with one and says what is missing without it", async () => {
    const { port } = await startTarget({ credentials: serverSide(true) });
    const caCert = material.pem("ca.crt");
    const pair = { clientCert: material.pem("client.crt"), clientKey: material.pem("client.key") };
    expect((await open(port, "gnmi.test", { mode: "verify-full", caCert, ...pair })).handle.credential).toBe(
      "accepted",
    );
    const without = await refused(port, "gnmi.test", { mode: "verify-full", caCert });
    expect(without).toMatchObject({ kind: "connection", message: expect.stringContaining("client certificate") });
  });
});

describe("no way back to plaintext", () => {
  test("TLS to a port without it is refused, and the credential never leaves", async () => {
    const received: Buffer[] = [];
    let connections = 0;
    const server: TcpServer = createServer((socket) => {
      connections++;
      socket.on("error", () => undefined);
      socket.on("data", (bytes: Buffer) => {
        received.push(bytes);
        socket.end("HTTP/1.1 400 Bad Request\r\n\r\n");
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as { port: number };
    try {
      const { kind, message } = await refused(port, "gnmi.test", { mode: "require" });
      expect(kind).toBe("connection");
      expect(message).toContain("answered without TLS");
      expect(connections).toBeGreaterThan(0);
      // Each connection began a TLS handshake (record type 22) and never an HTTP/2 preface.
      for (const bytes of received) expect(bytes[0]).toBe(22);
      expect(Buffer.concat(received).toString("latin1")).not.toContain("s3cret");
    } finally {
      server.close();
    }
  });
});
