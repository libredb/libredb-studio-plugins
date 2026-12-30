/**
 * Real handshakes, under Bun and under Node.js, on the socket the greeting went over: a certificate is checked in every
 * `verify-` mode against the host, and a server without TLS is told apart and is sent nothing in plain text but the
 * greeting.
 */
import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import { createServer, type Server, type Socket } from "node:net";
import path from "node:path";
import { TLS_UNANSWERED } from "../../src/errors";
import { Session } from "../../src/session";
import { tlsFailure } from "../../src/tls-failure";
import { type Broker, startBroker } from "../helpers/broker";
import { endpointAt, LOOPBACK_EGRESS } from "../helpers/endpoint";
import { runUnderNode } from "../helpers/node-child";
import { selfSignedPair } from "../helpers/self-signed";
import { runTlsCases, type TlsPorts } from "../helpers/tls-cases";

let broker: Broker;
let plain: Server;
let refusing: Server;
let ports: TlsPorts;
/** A fatal alert, "handshake failure". */
const ALERT = Buffer.from([21, 3, 3, 0, 2, 2, 40]);
const GREETED = Buffer.alloc(4);
/** What the servers without a certificate were sent, in order. */
const sent: string[] = [];

/** A listener that greets a client as a broker with TLS does, and then does `next` with what comes. */
async function greeting(next: (socket: Socket, bytes: Buffer) => void): Promise<Server> {
  const server = createServer((socket) => {
    socket.on("error", () => {});
    socket.once("data", (words: Buffer) => {
      sent.push(words.subarray(0, 5).toString());
      socket.write(GREETED);
      socket.once("data", (bytes: Buffer) => next(socket, bytes));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return server;
}
const portOf = (listener: Server): number => (listener.address() as { port: number }).port;

beforeAll(async () => {
  const tls = selfSignedPair();
  broker = await startBroker({ tls });
  plain = await greeting((socket, bytes) => {
    sent.push(String(bytes[0]));
    socket.destroy();
  });
  refusing = await greeting((socket) => socket.end(ALERT));
  ports = { tls: broker.port, plain: portOf(plain), refusing: portOf(refusing), certificate: tls.cert };
});

afterAll(async () => {
  await broker.stop();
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
    "connection: The server does not speak TLS on this port: choose SSL mode disable under SSL / TLS, or use a port of a broker that does.",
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

test("nothing but the greeting and a TLS handshake went to a server without TLS, and sign-ins went over TLS", () => {
  // The first byte of a TLS handshake is 22.
  expect(sent.filter((each) => each !== "CUBRS")).toEqual(["22", "22"]);
  expect(broker.signIns).toHaveLength(4);
  expect(new Set(broker.greetings)).toEqual(new Set(["CUBRS"]));
});

test("a refusal of a connection with a client certificate names the certificate, unless the server's own is the fault", () => {
  const refused = "db:33000 refused the TLS connection: check the client certificate and key under SSL / TLS.";
  expect(tlsFailure("db:33000", undefined, true).message).toBe(refused);
  expect(tlsFailure("db:33000", "ERR_SSL_TLSV1_ALERT_UNKNOWN_CA", true).message).toBe(refused);
  expect(tlsFailure("db:33000", "CERT_HAS_EXPIRED", true).message).toContain("does not trust");
});

test("a server that never answers the TLS greeting is given 8 seconds", async () => {
  const silent = await greeting(() => {});
  const original = setTimeout;
  const asked: unknown[] = [];
  const clock = spyOn(globalThis, "setTimeout").mockImplementation(((work: () => void, ms?: number) => {
    asked.push(ms);
    return original(work, ms === 8_000 ? 50 : ms);
  }) as typeof setTimeout);
  const endpoint = endpointAt(portOf(silent), {}, { tls: { mode: "require" } });
  const opening = Session.open(endpoint, LOOPBACK_EGRESS, AbortSignal.timeout(3_000));
  const refused = await opening.catch((error: unknown) => error).finally(() => clock.mockRestore());
  expect(refused).toMatchObject({ kind: "connection", message: TLS_UNANSWERED });
  expect(asked.filter((ms) => ms === 8_000)).toHaveLength(3);
  await new Promise((resolve) => silent.close(resolve));
});
