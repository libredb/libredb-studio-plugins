/**
 * Real handshakes, under Bun and under Node.js: a certificate is checked in every `verify-` mode against the host, and
 * a server without TLS is told apart and is sent nothing in plain text.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { createServer, type Server } from "node:net";
import path from "node:path";
import { type HanaServer, startHanaServer } from "../helpers/hana-server";
import { runUnderNode } from "../helpers/node-child";
import { selfSignedPair } from "../helpers/self-signed";
import { runTlsCases, type TlsPorts } from "../helpers/tls-cases";

let server: HanaServer;
let plain: Server;
let refusing: Server;
let ports: TlsPorts;
/** A fatal alert, "handshake failure". */
const ALERT = Buffer.from([21, 3, 3, 0, 2, 2, 40]);
/** What the server without TLS was sent. */
const sent: Buffer[] = [];

beforeAll(async () => {
  const tls = selfSignedPair();
  server = await startHanaServer({ tls });
  // It closes the connection on a greeting it cannot read, as a server without TLS does.
  plain = createServer((socket) => {
    socket.on("error", () => {});
    socket.once("data", (bytes: Buffer) => {
      sent.push(bytes);
      socket.destroy();
    });
  });
  await new Promise<void>((resolve) => plain.listen(0, "127.0.0.1", resolve));
  refusing = createServer((socket) => {
    socket.on("error", () => {});
    socket.once("data", () => socket.end(ALERT));
  });
  await new Promise<void>((resolve) => refusing.listen(0, "127.0.0.1", resolve));
  const portOf = (listener: Server) => (listener.address() as { port: number }).port;
  ports = { tls: server.port, plain: portOf(plain), refusing: portOf(refusing), certificate: tls.cert };
});

afterAll(async () => {
  await server.stop();
  await new Promise((resolve) => plain.close(resolve));
  await new Promise((resolve) => refusing.close(resolve));
});

const UNTRUSTED =
  "connection: presented a certificate Studio does not trust for this host: check the CA certificate under SSL / TLS, and that the certificate names the host set in Host.";

const EXPECTED = {
  trusted: "answered",
  unchecked: "answered",
  untrusted: UNTRUSTED,
  "untrusted by the system": UNTRUSTED,
  "another name": UNTRUSTED,
  "another name through a tunnel": UNTRUSTED,
  "no TLS":
    "connection: The server does not speak TLS on this port: choose SSL mode disable under SSL / TLS, or use a port of a server that does.",
  refused:
    "connection: The TLS connection to localhost failed: the server has no certificate that fits, or it takes only clients with a certificate, which is set under SSL / TLS.",
};

test("every handshake ends as it must under Bun", async () => {
  expect(await runTlsCases(ports)).toEqual(EXPECTED);
});

test("every handshake ends as it must under Node.js", async () => {
  const file = path.join(import.meta.dir, "..", "helpers", "tls-cases.ts");
  expect(await runUnderNode(file, [JSON.stringify(ports)], { heapMiB: 256, timeoutMs: 30_000 })).toEqual(EXPECTED);
}, 40_000);

test("a server without TLS was sent a TLS greeting and nothing else", () => {
  // The first byte of a TLS handshake.
  expect(sent.map(([first]) => first)).toEqual([22, 22]);
});
