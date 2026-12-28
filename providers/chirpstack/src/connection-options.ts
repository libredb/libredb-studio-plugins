/**
 * Reads an open's context into what the gRPC client is opened with. No socket opens here: every refusal is raised
 * before a channel exists, names the field and never repeats its value.
 *
 * The connection's fields reach this module as the caller wrote them, so each is checked for its type. Under an SSH
 * tunnel `host` and `port` are the tunnel's local end, and `tunnelFarEnd` is the server: the channel dials the first,
 * and the TLS identity, the plaintext rule and every sentence name the second.
 *
 * This module imports the SDK's gRPC entry, and with it grpc-js, so only the driver's side of the lazy boundary does
 * (`wire.ts`).
 */
import type { OpenContext } from "@libredb/provider-sdk/calls";
import {
  type GrpcChannelConfig,
  type GrpcConfigWords,
  grpcEndpointHost,
  grpcTarget,
  grpcTlsIdentity,
  readGrpcTlsPanel,
} from "@libredb/provider-sdk/grpc";
import { validatePort } from "@libredb/provider-sdk/net";
import { ChirpstackFailure, type FailureFacts } from "./errors";
import { readUuid } from "./identifiers";
import { plaintextKeyRefusal } from "./plaintext";
import { secretForms } from "./server-text";

const DEFAULT_PORT = 8080;
/**
 * The most bytes of one answer; a page of 1,000 devices is about 100 KB. It is also what bounds the memory of an answer:
 * an empty row takes two bytes, so 8 MiB holds about 4,000,000 of them, all decoded before the package cuts them. With
 * 4,100,000 in one queue answer, a Node.js process that read it peaked at 2.1 GB of resident memory.
 */
const RECEIVE_CAP_BYTES = 8 * 1024 * 1024;
/** The TLS server name sent to a server addressed by IP, a name that never resolves (RFC 6761). */
const IP_SERVER_NAME = "chirpstack.invalid";
/** The characters a bearer token can carry (RFC 6750). */
const BEARER_TOKEN = /^[A-Za-z0-9._~+/=-]+$/;

/** What a session's client is opened with. */
export interface ConnectionOptions {
  readonly channel: GrpcChannelConfig;
  readonly apiKey: string;
  /** The tenant the connection names, in lower case. */
  readonly tenant?: string;
  readonly facts: FailureFacts;
}

const config = (message: string) => new ChirpstackFailure("config", message);
const wrongType = (field: string, expected: string) =>
  config(`The connection's ${field} must be ${expected}; nothing was sent.`);
const WORDS: GrpcConfigWords = { engine: "ChirpStack", refuse: config, wrongType };

function optionalText(value: unknown, field: string): string | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string") throw wrongType(field, "a string");
  return value;
}

function apiKeyOf(value: unknown): string {
  const key = optionalText(value, "password");
  if (key === undefined)
    throw config("ChirpStack needs an API key: create one under API keys in ChirpStack, and paste it under API key.");
  if (!BEARER_TOKEN.test(key))
    throw config(
      "The API key holds a character no API key can carry, such as a space or a line break. Paste it again; nothing was sent.",
    );
  return key;
}

function tenantOf(value: unknown): string | undefined {
  const text = optionalText(value, "database");
  const tenant = readUuid(text);
  if (text !== undefined && tenant === undefined)
    throw config(
      "Tenant ID takes the tenant's UUID, such as 52f14cd4-c6f1-4fbd-8f87-4025e1d49242, not its name. ChirpStack's web interface shows it in the tenant's address. Nothing was sent.",
    );
  return tenant;
}

/** @throws {ChirpstackFailure} Of kind `config`, for every field the package cannot open with. */
export function readConnection(ctx: OpenContext): ConnectionOptions {
  const { connection, socketEgress, tunnelFarEnd } = ctx;
  if (socketEgress === undefined)
    throw config("This call carries no socket egress service, so the ChirpStack provider dials nothing.");
  const dialled = {
    host: grpcEndpointHost(connection.host, WORDS),
    port: validatePort(connection.port ?? DEFAULT_PORT, config),
  };
  const server =
    tunnelFarEnd === undefined
      ? dialled
      : { host: grpcEndpointHost(tunnelFarEnd.host, WORDS), port: validatePort(tunnelFarEnd.port, config) };
  const apiKey = apiKeyOf(connection.password);
  const tenant = tenantOf(connection.database);
  const consent = connection.allowInsecureAuth ?? false;
  if (typeof consent !== "boolean") throw wrongType("allowInsecureAuth", "true or false");
  const tls = readGrpcTlsPanel(ctx.tls, WORDS);
  const refusal = plaintextKeyRefusal({
    host: server.host,
    tunnelled: tunnelFarEnd !== undefined,
    tls: tls !== undefined,
    consented: consent,
  });
  if (refusal !== undefined) throw config(refusal);
  return {
    channel: {
      target: grpcTarget(dialled.host, dialled.port),
      lookup: (host) => socketEgress.lookup(host),
      ...(tls === undefined ? {} : { tls: grpcTlsIdentity(tls, server.host, IP_SERVER_NAME) }),
      receiveCapBytes: RECEIVE_CAP_BYTES,
      retries: "none",
      unsent: () => new ChirpstackFailure("cancelled", "The read was cancelled before anything was sent."),
    },
    apiKey,
    ...(tenant === undefined ? {} : { tenant }),
    facts: {
      endpoint: grpcTarget(server.host, server.port).slice("dns:".length),
      tls: tls !== undefined,
      secretForms: secretForms([apiKey]),
    },
  };
}
