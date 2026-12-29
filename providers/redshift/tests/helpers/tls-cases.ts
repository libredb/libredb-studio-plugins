/**
 * Every way a TLS connection of the package ends, against the servers whose ports it is handed.
 * `tests/unit/tls-handshake.test.ts` calls it under Bun, and runs it as a child under Node.js.
 */
import { RedshiftError } from "../../src/errors";
import { Session } from "../../src/session";
import { endpointAt, LOOPBACK_EGRESS } from "./endpoint";

export interface TlsPorts {
  /** A server with TLS, one that says no to it, and ones that say yes and go on with an alert, or with no TLS. */
  readonly tls: number;
  readonly plain: number;
  readonly refusing: number;
  readonly early: number;
  readonly certificate: string;
}

const CASES = [
  { name: "trusted", host: "localhost", mode: "verify-full", trusts: true, to: "tls" },
  { name: "unchecked", host: "localhost", mode: "require", trusts: false, to: "tls" },
  { name: "untrusted", host: "localhost", mode: "verify-full", trusts: false, to: "tls" },
  { name: "untrusted by the system", host: "localhost", mode: "verify-system", trusts: false, to: "tls" },
  { name: "another name", host: "127.0.0.1", mode: "verify-ca", trusts: true, to: "tls" },
  {
    name: "another name through a tunnel",
    host: "localhost",
    mode: "verify-full",
    trusts: true,
    to: "tls",
    far: "far.example",
  },
  { name: "no TLS", host: "localhost", mode: "require", trusts: false, to: "plain" },
  { name: "refused", host: "localhost", mode: "require", trusts: false, to: "refusing" },
  { name: "bytes behind the yes", host: "localhost", mode: "require", trusts: false, to: "early" },
] as const;

async function outcome(port: number, each: (typeof CASES)[number], ca: string): Promise<string> {
  try {
    const endpoint = endpointAt(
      port,
      { host: each.host },
      {
        tls: { mode: each.mode, ...(each.trusts ? { caCert: ca } : {}) },
        ...("far" in each ? { tunnelFarEnd: { host: each.far, port } } : {}),
      },
    );
    await (await Session.open(endpoint, LOOPBACK_EGRESS, AbortSignal.timeout(5_000))).leave();
    return "answered";
  } catch (error) {
    if (error instanceof RedshiftError)
      return `${error.kind}: ${error.message.replace(/^\S+:\d+ /, "").replace(/:\d+(?= failed)/, "")}`;
    throw error;
  }
}

export async function runTlsCases(ports: TlsPorts): Promise<Record<string, string>> {
  const outcomes: Record<string, string> = {};
  for (const each of CASES) {
    // oxlint-disable-next-line no-await-in-loop -- one connection after another, so each outcome is its own.
    outcomes[each.name] = await outcome(ports[each.to], each, ports.certificate);
  }
  return outcomes;
}

const [handed] = process.argv.slice(2);
if (handed?.startsWith("{")) console.log(JSON.stringify(await runTlsCases(JSON.parse(handed) as TlsPorts)));
