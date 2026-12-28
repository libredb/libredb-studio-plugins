/**
 * Every way a TLS connection of the package ends, over TCP and over HTTP, against the listeners whose ports it is
 * handed. `tests/unit/tls-handshake.test.ts` calls it under Bun, and runs it as a child under Node.js.
 */
import { HiveError } from "../../src/errors";
import { encodeCall } from "../../src/thrift/codec";
import { connect } from "../../src/transport";
import { endpointAt, LOOPBACK_EGRESS } from "./endpoint";

export interface TlsPorts {
  /** Listeners with TLS and without, for each transport. */
  readonly tls: { readonly binary: number; readonly http: number };
  readonly plain: { readonly binary: number; readonly http: number };
  readonly certificate: string;
}

const CASES = [
  { name: "trusted", host: "localhost", mode: "verify-full", trusts: true, to: "tls" },
  { name: "unchecked", host: "localhost", mode: "require", trusts: false, to: "tls" },
  { name: "untrusted", host: "localhost", mode: "verify-full", trusts: false, to: "tls" },
  { name: "untrusted by the system", host: "localhost", mode: "verify-system", trusts: false, to: "tls" },
  { name: "another name", host: "127.0.0.1", mode: "verify-ca", trusts: true, to: "tls" },
  { name: "no TLS", host: "localhost", mode: "require", trusts: false, to: "plain" },
] as const;

async function outcome(port: number, transport: string, each: (typeof CASES)[number], ca: string): Promise<string> {
  const signal = AbortSignal.timeout(5_000);
  try {
    const endpoint = endpointAt(
      port,
      { host: each.host, thriftTransport: transport, user: "alice", password: "pass-of-alice" },
      { tls: { mode: each.mode, ...(each.trusts ? { caCert: ca } : {}) } },
    );
    const connection = await connect(endpoint, LOOPBACK_EGRESS, signal);
    await connection.call(encodeCall("Call", 1, []), signal);
    connection.close();
    return "answered";
  } catch (error) {
    if (error instanceof HiveError) return `${error.kind}: ${error.message.replace(/^\S+:\d+ /, "")}`;
    throw error;
  }
}

export async function runTlsCases(ports: TlsPorts): Promise<Record<string, string>> {
  const outcomes: Record<string, string> = {};
  for (const transport of ["binary", "http"] as const) {
    for (const each of CASES) {
      const port = ports[each.to][transport];
      // oxlint-disable-next-line no-await-in-loop -- one connection after another, so each outcome is its own.
      outcomes[`${transport}, ${each.name}`] = await outcome(port, transport, each, ports.certificate);
    }
  }
  return outcomes;
}

const [handed] = process.argv.slice(2);
if (handed?.startsWith("{")) console.log(JSON.stringify(await runTlsCases(JSON.parse(handed) as TlsPorts)));
