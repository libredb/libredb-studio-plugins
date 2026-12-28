/**
 * Cloudflare D1's provider implementation: the four calls every engine answers, open, close, health and console
 * execute, over the D1 REST API (./transport).
 *
 * - The open checks the connection's fields (./connection), builds the session's transport and proves the database with
 *   `SELECT 1`, so a wrong ID or token fails at Test Connection rather than at the first query.
 * - Console execute sends the statement text as written: the API runs several statements separated by semicolons as
 *   one batch and answers one result per statement, so each becomes one result source, in order. A number D1 may have
 *   rounded brings a warning.
 * - Health reads the database size the API reports after a `SELECT 1`; D1 states no cache, session or slow query
 *   reading through this API.
 *
 * EVERY REQUEST GOES THROUGH THE CALL'S EGRESS SERVICE: the transport resolves each host it dials through the lookup
 * the open's `ctx.socketEgress` answers, and an open with no service dials nothing.
 *
 * The package offers no read-only mode of its own, so a session a host asks to be read-only is refused at its open.
 */
import {
  type CallContext,
  type Column,
  type ExecuteAnswer,
  type HealthInfo,
  type OpenContext,
  type ProviderImpl,
  rowsSource,
  type Warning,
} from "@libredb/provider-sdk/calls";
import { providerError } from "@libredb/provider-sdk/errors";
import type { LookupSource } from "@libredb/provider-sdk/net";
import { uniqueFieldNames } from "@libredb/provider-sdk/rows";
import { formatBytes } from "@libredb/provider-sdk/values";
import { resolveConnection } from "./connection";
import { CLOUDFLARE_API, type D1Origin, type D1StatementResult, D1Transport } from "./transport";

/** One open session: its transport. */
export interface D1Session {
  readonly transport: D1Transport;
}

/** Options a test passes; Studio's record takes none, so it always dials Cloudflare's API. */
export interface D1ProviderOptions {
  readonly origin?: D1Origin;
}

export const NO_EGRESS_SERVICE =
  "This open was handed no socket egress service, so the D1 provider dials nothing. Studio's host always passes one.";

export const NO_READ_ONLY_MODE =
  "The D1 provider has no read-only mode. Give the connection an API token with the D1 Read permission instead.";

export const ROUNDED_INTEGERS =
  "D1 rounds an integer past 2^53 before it answers, so such a number here may not be the stored one, and a condition on it may find another row. CAST(column AS TEXT) reads it exactly.";

function egressLookup(ctx: Pick<CallContext, "socketEgress">): LookupSource {
  const egress = ctx.socketEgress;
  if (egress === undefined) throw providerError("config", { message: NO_EGRESS_SERVICE });
  return (host) => egress.lookup(host);
}

const isByte = (value: unknown) => typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 255;

/**
 * A cell as the grid takes it: text, a number, a boolean or null as the API sent it, and a BLOB, which the API sends as
 * a list of its byte values, as those bytes, so an export writes a BLOB and not text. A `Buffer`, since a plain
 * `Uint8Array` leaves the host's JSON as an object of indexes. Anything else is its JSON text, so no value is dropped.
 */
function cell(value: unknown): unknown {
  if (value === null || typeof value !== "object") return value;
  return Array.isArray(value) && value.every(isByte) ? Buffer.from(value as number[]) : JSON.stringify(value);
}

/** One statement's result source: its columns made unique, its rows, and the rows it returned or changed. */
function sourceOf(result: D1StatementResult) {
  const columns: Column[] = uniqueFieldNames(result.columns).map((name) => ({ name }));
  const rows = result.rows.map((row) => row.map(cell));
  const rowCount = result.columns.length === 0 ? result.changes : rows.length;
  return rowsSource(columns, rows, rowCount);
}

/** The magnitude of SQLite's widest integer; a larger number is a REAL, which no rounding of an integer made. */
const WIDEST_INTEGER = 2 ** 63;

/** Whether `value` is a number an integer past the range a double keeps exact may have been rounded to. */
function mayBeRounded(value: unknown): boolean {
  if (typeof value !== "number" || !Number.isInteger(value) || Number.isSafeInteger(value)) return false;
  return Math.abs(value) <= WIDEST_INTEGER;
}

function warningsOf(results: readonly D1StatementResult[]): Warning[] {
  const rounded = results.some((result) => result.rows.some((row) => row.some(mayBeRounded)));
  return rounded ? [{ message: ROUNDED_INTEGERS }] : [];
}

export function d1ProviderImpl(options: D1ProviderOptions = {}): ProviderImpl<D1Session> {
  const origin = options.origin ?? CLOUDFLARE_API;
  return {
    async open(ctx: OpenContext) {
      if (ctx.policy.refuseWrites || ctx.policy.readOnly) throw providerError("config", { message: NO_READ_ONLY_MODE });
      const connection = resolveConnection(ctx);
      const transport = new D1Transport(origin, connection, egressLookup(ctx));
      try {
        await transport.probe(ctx.signal);
      } catch (error) {
        transport.close();
        throw error;
      }
      return { handle: { transport } };
    },

    async close(session) {
      session.transport.close();
    },

    async health(session, ctx): Promise<HealthInfo> {
      const { sizeAfter: size } = await session.transport.probe(ctx.signal);
      return {
        databaseSize: size === undefined ? "N/A" : formatBytes(size),
        cacheHitRatio: "N/A",
        slowQueries: [],
        activeSessions: [],
      };
    },

    console: {
      async execute(session, request, ctx): Promise<ExecuteAnswer> {
        const startedAt = performance.now();
        const results = await session.transport.execute(request.statement, ctx.signal);
        return {
          results: results.map(sourceOf),
          warnings: warningsOf(results),
          executionTimeMs: Math.round(performance.now() - startedAt),
          pageApplied: false,
        };
      },
    },
  };
}
