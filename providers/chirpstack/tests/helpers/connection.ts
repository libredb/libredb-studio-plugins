/** What a test opens a connection with: the context Studio's host hands an open, and the keys the fake server knows. */
import type { ConnectionFieldValues, OpenContext, SocketEgress, TlsSettings } from "@libredb/provider-sdk/calls";
import { envReader } from "@libredb/provider-sdk/calls";
import { passThroughEgress } from "./egress";

const claims = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
const token = (body: object, signature: string) =>
  `${claims({ typ: "JWT", alg: "HS256" })}.${claims(body)}.${Buffer.from(signature).toString("base64url")}`;

/** Made here with the claims ChirpStack 4.20.2 writes; no server ever issued them. */
const KEY_CLAIMS = { aud: "chirpstack", iss: "chirpstack", sub: "c1d9a3c8-7f49-4f8a-a7a6-5d9b5d4f2f10", typ: "key" };
export const TENANT_KEY = token(KEY_CLAIMS, "not-a-signature-tenant");
export const ADMIN_KEY = token(KEY_CLAIMS, "not-a-signature-admin");
export const LOGIN_TOKEN = token({ ...KEY_CLAIMS, typ: "user", exp: 4_102_444_800 }, "not-a-signature-login");

export interface Opening {
  readonly connection?: ConnectionFieldValues;
  readonly tls?: TlsSettings;
  readonly tunnelFarEnd?: { readonly host: string; readonly port: number };
  /** Null for a context without the service. */
  readonly socketEgress?: SocketEgress | null;
  readonly timeoutMs?: number;
}

export function callContext(timeoutMs = 20_000, socketEgress: SocketEgress | null = passThroughEgress()) {
  return {
    deadline: Date.now() + timeoutMs,
    signal: AbortSignal.timeout(timeoutMs + 1_000),
    env: envReader([], () => undefined),
    ...(socketEgress === null ? {} : { socketEgress }),
  };
}

export function openContext(opening: Opening = {}): OpenContext {
  const fields = { host: "127.0.0.1", port: 8080, password: TENANT_KEY, ...opening.connection };
  return {
    ...callContext(opening.timeoutMs, opening.socketEgress),
    engine: "chirpstack",
    connectionId: "chirpstack-test",
    // An unset field is absent, as Studio's host sends it.
    connection: Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined)),
    ...(opening.tls === undefined ? {} : { tls: opening.tls }),
    ...(opening.tunnelFarEnd === undefined ? {} : { tunnelFarEnd: opening.tunnelFarEnd }),
    egress: { blocksPrivateHosts: false, source: "default" },
    trust: { certificates: [] },
    policy: {
      readOnly: false,
      sendsStatements: true,
      allowExternalFileAccess: false,
      refuseWrites: false,
      managed: false,
      literalSeedFile: false,
    },
  };
}
