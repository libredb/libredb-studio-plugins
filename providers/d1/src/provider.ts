/**
 * Cloudflare D1's provider implementation: the four calls every engine answers, open, close, health and console
 * execute, over the D1 REST API (./transport).
 *
 * - The open checks the connection's fields (./connection), builds the session's transport and proves the database with
 *   `SELECT 1`, so a wrong ID or token fails at Test Connection rather than at the first query.
 * - Console execute sends the statement text as written: the API runs several statements separated by semicolons as
 *   one batch and answers one result per statement, so each becomes one result source, in order.
 * - Health reads the database size the API reports after a `SELECT 1`; D1 states no cache, session or slow query
 *   reading through this API.
 *
 * EVERY REQUEST GOES THROUGH THE CALL'S EGRESS SERVICE: the transport resolves each host it dials through the lookup
 * the open's `ctx.socketEgress` answers, and an open with no service dials nothing.
 */
import {
  type CallContext,
  type Column,
  type ExecuteAnswer,
  type HealthInfo,
  type OpenContext,
  type ProviderImpl,
  rowsSource,
} from "@libredb/provider-sdk/calls";
import { providerError } from "@libredb/provider-sdk/errors";
import type { LookupSource } from "@libredb/provider-sdk/net";
import { uniqueFieldNames } from "@libredb/provider-sdk/rows";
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

const PROBE = "SELECT 1";

const NO_EGRESS_SERVICE =
  "This open was handed no socket egress service, so the D1 provider dials nothing. Studio's host always passes one.";

function egressLookup(ctx: Pick<CallContext, "socketEgress">): LookupSource {
  const egress = ctx.socketEgress;
  if (egress === undefined) throw providerError("config", { message: NO_EGRESS_SERVICE });
  return (host) => egress.lookup(host);
}

/**
 * A cell as the grid takes it: text, a number, a boolean or null as the API sent it, and anything else, such as a
 * BLOB the API sends as an array of byte values, as its JSON text, so no value is dropped.
 */
function cell(value: unknown): unknown {
  if (value === null || typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return value;
  }
  return JSON.stringify(value);
}

/** One statement's result source: its columns made unique, its rows, and the rows it returned or changed. */
function sourceOf(result: D1StatementResult) {
  const columns: Column[] = uniqueFieldNames(result.columns).map((name) => ({ name }));
  const rows = result.rows.map((row) => row.map(cell));
  const rowCount = result.columns.length === 0 ? result.changes : rows.length;
  return rowsSource(columns, rows, rowCount);
}

/** A byte count as Studio's health panel shows sizes: B, KB, MB or GB with one decimal. */
export function formatBytes(bytes: number): string {
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return unit === 0 ? `${value} B` : `${value.toFixed(1)} ${units[unit]}`;
}

export function d1ProviderImpl(options: D1ProviderOptions = {}): ProviderImpl<D1Session> {
  const origin = options.origin ?? CLOUDFLARE_API;
  return {
    async open(ctx: OpenContext) {
      const connection = resolveConnection(ctx);
      const transport = new D1Transport(origin, connection, egressLookup(ctx));
      try {
        await transport.raw(PROBE, ctx.signal);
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
      const [probe] = await session.transport.raw(PROBE, ctx.signal);
      const size = probe?.sizeAfter;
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
        const results = await session.transport.raw(request.statement, ctx.signal);
        return {
          results: results.map(sourceOf),
          warnings: [],
          executionTimeMs: Math.round(performance.now() - startedAt),
          pageApplied: false,
        };
      },
    },
  };
}
