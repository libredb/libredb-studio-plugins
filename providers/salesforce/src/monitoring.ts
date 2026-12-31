/**
 * Health, the one panel and what Test Connection adds. The check every minute asks for the versions the address
 * serves, which counts as no call and takes no sign-in, so it proves nothing about one and does not say so.
 */
import type { CheckCaution, DatabaseOverview, HealthInfo } from "@libredb/provider-sdk/calls";
import { CHECK_PATH, type Client, jsonOf, REDIRECTED, type Send } from "./client";
import { SalesforceError } from "./errors";
import { API_VERSION } from "./operations";
import {
  API_OFF,
  NO_CALLS_LEFT,
  NOT_ALLOWED,
  NOT_AVAILABLE,
  notSalesforce,
  TOKEN_NOT_TAKEN,
  VERSION_GONE,
} from "./refusals";
import { isHigh } from "./usage";

export const SERVER_VERSION = `Salesforce REST API ${API_VERSION}`;

export async function readHealth(send: Send): Promise<HealthInfo> {
  const started = performance.now();
  const versions = jsonOf((await send({ operation: "versions" })).text);
  if (!Array.isArray(versions) || !versions.every((each) => typeof each?.version === "string")) throw notSalesforce();
  if (!versions.some(({ version }) => version === API_VERSION)) throw new SalesforceError("connection", VERSION_GONE);
  return {
    databaseSize: "N/A",
    cacheHitRatio: "N/A",
    slowQueries: [],
    activeSessions: [],
    description: `The address answers and serves version ${API_VERSION}. The sign-in is not part of this check.`,
    roundTripMs: Math.round(performance.now() - started),
  };
}

/** The org's calls and this session's. One call is sent where no answer has said yet how many the org has used. */
export async function readOverview(client: Client, send: Send): Promise<DatabaseOverview> {
  if (client.usage() === undefined) await send({ operation: "root" });
  const usage = client.usage();
  return {
    version: SERVER_VERSION,
    uptime: "N/A",
    maxConnections: 0,
    databaseSize: "N/A",
    tableCount: 0,
    indexCount: 0,
    metrics: [
      ...(usage === undefined
        ? []
        : [
            { id: "calls-used", label: "API calls used by the org (24 h)", value: usage.used },
            { id: "calls-allowed", label: "API calls the org may use (24 h)", value: usage.allowed },
          ]),
      { id: "calls-sent", label: "API calls sent by this session", value: client.calls() },
    ],
  };
}

/** The refusals of a first request that are told as they are. No other is, since one may hold a server's words. */
const TOLD: ReadonlySet<string> = new Set([
  API_OFF,
  NO_CALLS_LEFT,
  NOT_ALLOWED,
  NOT_AVAILABLE,
  REDIRECTED,
  TOKEN_NOT_TAKEN,
  VERSION_GONE,
]);
const TOO_LATE = "Salesforce did not answer in time.";
const NOT_ANSWERED = "The API did not answer a first request.";
/** Without the numbers: Studio saves the connection where a second try is answered the same words. */
const CALLS_HIGH =
  "The org has used 80% or more of its API calls of the last 24 hours. Studio's reads count too. Monitoring shows the numbers.";

/** What is told of a refusal, in the same words at each try: a wait or a runtime's code would change them. */
function reasonOf({ kind, message }: SalesforceError): string {
  if (kind === "timeout") return TOO_LATE;
  if (kind === "connection" && message.endsWith(CHECK_PATH)) return `The connection failed. ${CHECK_PATH}`;
  return TOLD.has(message) ? message : NOT_ANSWERED;
}

/** Whether the API takes the token, and whether the org's calls run low. */
export async function checkConnection(client: Client, send: Send): Promise<readonly CheckCaution[]> {
  try {
    await send({ operation: "root" });
  } catch (error) {
    if (!(error instanceof SalesforceError)) throw error;
    return [{ id: "api-refused", text: `The sign-in worked. ${reasonOf(error)}` }];
  }
  const usage = client.usage();
  return usage !== undefined && isHigh(usage) ? [{ id: "calls-high", text: CALLS_HIGH }] : [];
}
