/**
 * The child tests/integration/tls-broken.test.ts starts with `NODE_EXTRA_CA_CERTS` naming its test certificate, which
 * the runtime reads only when it starts: a session opens over TLS against the stand-in, then the stand-in reads a
 * write whole and the TLS stream breaks before any answer. It prints what the stand-in received and the refusal.
 *
 * A plain TCP relay stands between the two, so the stand-in can put bytes that are no TLS record on the client's socket.
 */
import { readFileSync } from "node:fs";
import { lookup as dnsLookup } from "node:dns";
import { type AddressInfo, connect, createServer, type LookupFunction, type Socket } from "node:net";
import { D1Transport } from "../../src/transport";
import { ok, result, startD1Server } from "./d1-server";
import { ACCOUNT_ID, DATABASE_ID, refusalOf, rejection, TOKEN } from "./served";

/** What the child prints: the bodies the stand-in read, and the refusal of the write. */
export interface BrokenTlsOutcome {
  readonly received: readonly unknown[];
  readonly refusal: { readonly kind: unknown; readonly message: string };
}

const [certFile = "", keyFile = ""] = process.argv.slice(2);
const server = await startD1Server({ cert: readFileSync(certFile, "utf8"), key: readFileSync(keyFile, "utf8") });
const clients = new Set<Socket>();
const relay = createServer((client) => {
  clients.add(client);
  const upstream = connect(server.port, "127.0.0.1");
  client.on("error", () => upstream.destroy());
  upstream.on("error", () => client.destroy());
  client.pipe(upstream).pipe(client);
});
await new Promise<void>((resolve) => relay.listen(0, "127.0.0.1", resolve));

const transport = new D1Transport(
  { scheme: "https", host: "localhost", port: (relay.address() as AddressInfo).port },
  { accountId: ACCOUNT_ID, databaseId: DATABASE_ID, token: TOKEN },
  () => dnsLookup as unknown as LookupFunction,
);
server.answer = () => ok([result(["1"], [[1]])]);
await transport.probe(AbortSignal.timeout(10_000));
server.answer = () => {
  for (const client of clients) client.write("this is no TLS record\n");
  return "hold";
};
const refusal = refusalOf(await rejection(transport.execute("INSERT INTO t VALUES (1)", AbortSignal.timeout(10_000))));
const outcome: BrokenTlsOutcome = { received: server.received.map(({ body }) => body), refusal };
console.log(JSON.stringify(outcome));
process.exit(0);
