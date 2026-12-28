/**
 * Real handshakes, under Bun and under Node.js: a certificate is checked in every `verify-` mode against the host, and
 * a server without TLS is told apart and is sent nothing in plain text.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import path from "node:path";
import { type HiveServer, startHiveServer } from "../helpers/hive-server";
import { runUnderNode } from "../helpers/node-child";
import { selfSignedPair } from "../helpers/self-signed";
import { runTlsCases, type TlsPorts } from "../helpers/tls-cases";

let servers: Record<"tlsBinary" | "tlsHttp" | "plainBinary" | "plainHttp", HiveServer>;
let ports: TlsPorts;

beforeAll(async () => {
  const tls = selfSignedPair();
  const answer = () => [];
  servers = {
    tlsBinary: await startHiveServer({ tls, answer }),
    tlsHttp: await startHiveServer({ tls, mode: "http", answer }),
    // As a server without TLS does, it closes the connection on a greeting it cannot read.
    plainBinary: await startHiveServer({ answer, closesOnOtherProtocol: true }),
    plainHttp: await startHiveServer({ mode: "http", answer }),
  };
  ports = {
    tls: { binary: servers.tlsBinary.port, http: servers.tlsHttp.port },
    plain: { binary: servers.plainBinary.port, http: servers.plainHttp.port },
    certificate: tls.cert,
  };
});

afterAll(() => Promise.all(Object.values(servers).map((server) => server.stop())));

const UNTRUSTED =
  "connection: presented a certificate Studio does not trust for this host: check the CA certificate under SSL / TLS, and that the certificate names the host set in Host.";
const WITHOUT_TLS =
  "connection: The server does not speak TLS on this port: choose SSL mode disable under SSL / TLS, or use the server's TLS port.";

const EXPECTED = Object.fromEntries(
  ["binary", "http"].flatMap((transport) => [
    [`${transport}, trusted`, "answered"],
    [`${transport}, unchecked`, "answered"],
    [`${transport}, untrusted`, UNTRUSTED],
    [`${transport}, untrusted by the system`, UNTRUSTED],
    [`${transport}, another name`, UNTRUSTED],
    [`${transport}, no TLS`, WITHOUT_TLS],
  ]),
);

test("every handshake ends as it must under Bun", async () => {
  expect(await runTlsCases(ports)).toEqual(EXPECTED);
});

test("every handshake ends as it must under Node.js", async () => {
  const file = path.join(import.meta.dir, "..", "helpers", "tls-cases.ts");
  expect(await runUnderNode(file, [JSON.stringify(ports)], { heapMiB: 256, timeoutMs: 30_000 })).toEqual(EXPECTED);
}, 40_000);

test("a server without TLS was sent no login and no call", () => {
  for (const server of [servers.plainBinary, servers.plainHttp]) {
    expect([server.logins, server.calls, server.headers]).toEqual([[], [], []]);
  }
});
