/**
 * Reads an open's context into the options the client opens its channel with. No socket opens here: every refusal is
 * raised before a channel exists, names the field and never its value.
 *
 * A connection sent to Studio's API arrives as the caller wrote it, so each field is checked for its type first. The
 * endpoint rule and the TLS panel are the SDK's gRPC entry's, which imports grpc-js, so this module sits on the
 * driver's side of the package's lazy boundary and only `wire.ts` imports it as a value.
 */
import type { OpenContext } from "@libredb/provider-sdk/calls";
import {
  type GrpcConfigWords,
  type GrpcTlsOptions,
  grpcEndpointHost,
  grpcTarget,
  grpcTlsIdentity,
  readGrpcTlsPanel,
} from "@libredb/provider-sdk/grpc";
import { validatePort } from "@libredb/provider-sdk/net";
import { GNMI_DEFAULT_PORT, IP_SERVER_NAME } from "./constants";
import { type EgressLookupSource, egressLookupSource } from "./egress";
import { configError, wrongType } from "./errors";
import { isLoopbackHost, plaintextRefusal } from "./plaintext";
import { originProblem } from "./read-request";
import { secretForms } from "./server-text";

export interface GnmiConnectionOptions {
  /** `dns:<host>:<port>` of what is dialled: the local forward under a tunnel. */
  readonly target: string;
  /** `<host>:<port>` as configured, the far end under a tunnel: what sentences name. */
  readonly endpoint: string;
  readonly tls?: GrpcTlsOptions;
  /** What each call carries: `username` and `password`, or nothing where no user is set. */
  readonly metadata: Readonly<Record<string, string>>;
  /** Every form of the password a target's text could hold. */
  readonly secretForms: readonly string[];
  /** The origin of every path that names none of its own; empty sends none. */
  readonly pathOrigin: string;
  /** `prefix.target` of every read; empty sends none. */
  readonly prefixTarget: string;
  /** No TLS, no tunnel and not this machine: only the consent box admitted it. */
  readonly plaintextByConsent: boolean;
  readonly lookup: EgressLookupSource;
}

/** What the options are read from. */
export type GnmiConnectionInput = Pick<OpenContext, "connection" | "tls" | "tunnelFarEnd" | "socketEgress">;

const WORDS: GrpcConfigWords = { engine: "gNMI", refuse: configError, wrongType };

/** gRPC metadata carries printable ASCII only, so another character would fail inside the client with no field named. */
const METADATA_TEXT = /^[\x20-\x7e]*$/;
const TARGET_NAME = /^[^\p{Cc}\p{Cf}]{1,255}$/u;

function optionalText(value: unknown, field: string): string {
  if (value === undefined || value === null) return "";
  if (typeof value !== "string") throw wrongType(field, "text");
  return value;
}

function credentialText(value: unknown, field: string): string {
  const text = optionalText(value, field);
  if (!METADATA_TEXT.test(text)) {
    throw configError(
      `The connection's ${field} holds a character gRPC metadata cannot carry: only printable ASCII is sent. Nothing was sent.`,
    );
  }
  return text;
}

/** The options of one open, or the refusal of its connection. */
export function readConnectionOptions(input: GnmiConnectionInput): GnmiConnectionOptions {
  const lookup = egressLookupSource(input.socketEgress);
  const config = input.connection;
  const dialled = { host: grpcEndpointHost(config.host, WORDS), port: portOf(config.port ?? GNMI_DEFAULT_PORT) };
  const far = input.tunnelFarEnd;
  const named = far === undefined ? dialled : { host: grpcEndpointHost(far.host, WORDS), port: portOf(far.port) };
  const user = credentialText(config.user, "user");
  const password = credentialText(config.password, "password");
  if (password !== "" && user === "") {
    throw configError("The connection has a password and no user: gNMI sends both, so fill in User or clear Password.");
  }
  const pathOrigin = optionalText(config.pathOrigin, "pathOrigin").trim();
  const problem = originProblem(pathOrigin);
  if (problem !== undefined) throw configError(`Path origin is refused: ${problem[1]}.`);
  const prefixTarget = optionalText(config.prefixTarget, "prefixTarget").trim();
  if (prefixTarget !== "" && !TARGET_NAME.test(prefixTarget)) {
    throw configError("Target name must be at most 255 characters with no control character.");
  }
  const material = readGrpcTlsPanel(input.tls, WORDS);
  const consent = config.allowInsecureAuth ?? false;
  if (typeof consent !== "boolean") throw wrongType("allowInsecureAuth", "true or false");
  const reach = { host: named.host, tunnelled: far !== undefined, tls: material !== undefined };
  const refusal = plaintextRefusal({ ...reach, consent });
  if (refusal !== undefined) throw configError(refusal);
  const target = grpcTarget(dialled.host, dialled.port);
  return {
    target,
    endpoint: grpcTarget(named.host, named.port).slice("dns:".length),
    ...(material === undefined ? {} : { tls: grpcTlsIdentity(material, named.host, IP_SERVER_NAME) }),
    metadata: user === "" ? {} : { username: user, password },
    secretForms: secretForms([password]),
    pathOrigin,
    prefixTarget,
    plaintextByConsent: !reach.tls && !reach.tunnelled && !isLoopbackHost(named.host),
    lookup,
  };
}

function portOf(value: unknown): number {
  return validatePort(value, configError);
}
