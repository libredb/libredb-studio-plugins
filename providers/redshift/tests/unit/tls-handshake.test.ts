/**
 * Real handshakes, under Bun and under Node.js: a certificate is checked in every `verify-` mode against the host, and
 * a server without TLS is told apart and is sent nothing in plain text.
 */
import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import { createServer, type Server } from "node:net";
import path from "node:path";
import { NO_ANSWER } from "../../src/errors";
import { Session } from "../../src/session";
import { endpointAt, LOOPBACK_EGRESS } from "../helpers/endpoint";
import { type FakeServer, fakeRedshift } from "../helpers/fake-redshift";
import { runUnderNode } from "../helpers/node-child";
import { selfSignedPair } from "../helpers/self-signed";
import { runTlsCases, type TlsPorts } from "../helpers/tls-cases";

let server: FakeServer;
let plain: FakeServer;
let refusing: Server;
let early: FakeServer;
let ports: TlsPorts;
/** A fatal alert, "handshake failure". */
const ALERT = Buffer.from([21, 3, 3, 0, 2, 2, 40]);

beforeAll(async () => {
  const tls = selfSignedPair();
  server = await fakeRedshift({ tls });
  plain = await fakeRedshift();
  early = await fakeRedshift({ toTls: Buffer.from("SR") });
  refusing = createServer((socket) => {
    socket.on("error", () => {});
    socket.once("data", () => {
      socket.write("S");
      socket.once("data", () => socket.end(ALERT));
    });
  });
  await new Promise<void>((resolve) => refusing.listen(0, "127.0.0.1", resolve));
  const { port } = refusing.address() as { port: number };
  ports = { tls: server.port, plain: plain.port, refusing: port, early: early.port, certificate: tls.cert };
});

afterAll(async () => {
  await Promise.all([server.stop(), plain.stop(), early.stop()]);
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
  "no TLS": "connection: The server does not offer TLS on this port. Nothing was signed in.",
  "bytes behind the yes": "connection: The server's answer is not Redshift's protocol. Check Host and Port.",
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

test("a server that offers no TLS, or sends more than its yes, is sent nothing behind the request", () => {
  for (const each of [plain, early]) {
    expect(each.tlsRequests.count).toBeGreaterThan(0);
    expect([each.startups, each.strange]).toEqual([[], []]);
  }
});

test.each([
  ["the request for TLS", { mode: "require" }],
  ["the first message", undefined],
] as const)("a server that never answers %s is given 20 seconds", async (_what, tls) => {
  const silent = createServer((socket) => socket.on("error", () => {}).resume());
  await new Promise<void>((resolve) => silent.listen(0, "127.0.0.1", resolve));
  const { port } = silent.address() as { port: number };
  const original = setTimeout;
  const clock = spyOn(globalThis, "setTimeout").mockImplementation(((work: () => void, ms?: number) =>
    original(work, ms === 20_000 ? 20 : ms)) as typeof setTimeout);
  const endpoint = endpointAt(port, {}, tls === undefined ? {} : { tls });
  const opening = Session.open(endpoint, LOOPBACK_EGRESS, AbortSignal.timeout(3_000));
  const refused = await opening.catch((error: unknown) => error).finally(() => clock.mockRestore());
  expect(refused).toMatchObject({ kind: "connection", message: NO_ANSWER });
  await new Promise((resolve) => silent.close(resolve));
});

test("a request to cancel goes out under TLS, and to a server whose certificate is checked", async () => {
  const [own, other] = [selfSignedPair(), selfSignedPair()];
  let shown = own;
  const answering = await fakeRedshift({
    get tls() {
      return shown;
    },
    answer: () => ({ hangs: true }),
  });
  const endpoint = endpointAt(
    answering.port,
    { host: "localhost" },
    { tls: { mode: "verify-full", caCert: own.cert } },
  );
  const session = await Session.open(endpoint, LOOPBACK_EGRESS, AbortSignal.timeout(5_000));
  const running = session.send([{ text: "SELECT 1", described: true, limit: 0 }]).catch((error: unknown) => error);
  shown = other;
  await session.requestCancel();
  expect([answering.tlsRequests.count, answering.requests.length]).toEqual([2, 0]);
  shown = own;
  await session.requestCancel();
  expect([answering.tlsRequests.count, answering.requests.length]).toEqual([3, 1]);
  expect(await running).toMatchObject({ kind: "cancelled" });
  await session.leave();
  await answering.stop();
});
