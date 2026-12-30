/**
 * LibreDB's provider implementation: an embedded LibreDB store file on the Studio server, opened in this process
 * through the driver the package bundles (./session.ts).
 *
 * COMPOSITION AND DELEGATION ONLY. The session lives in ./session.ts, the one-writer-per-file registry in ./handles.ts,
 * the command reader in ./command.ts, the agent's read-only file system in ./read-only-file.ts, the file checks in
 * ./files.ts and the error kinds in ./errors.ts. What stays here is each call's request read into the session's
 * method and its answer written in the contract's form, every failure thrown as the contract's error (`toThrown`).
 *
 * WHICH FILE. The package opens the file Studio admitted (`ctx.admittedFile`, an absolute path) and nothing else:
 * Studio read it from `database`, resolved it against its working directory, and refused there a reserved path and a
 * NUL byte. An open handed no admitted file is refused by name.
 *
 * WHAT IS OFFERED. Console execute honours `offset` and `readOnly`, and no parameters, since the command grammar binds
 * none. `prefix` and `range` apply the page they are asked for (`pageApplied`), and a page of more than about 1 MiB is
 * read on as Studio asks for its rows; `get`, `put` and `delete` answer one row and refuse an offset. No cancel, since
 * a command runs synchronously on the host's thread inside this process and cannot be stopped midway; no end of a scope
 * and no transaction, since the grammar has no transaction verb. The tree is offered, with no source (no kind declares
 * one) and no key scan; no maintenance, so the library's `compact()` is not run from here; the overview, tables,
 * indexes and storage panels.
 */
import type {
  CallContext,
  Column,
  ExecuteAnswer,
  ExecuteRequest,
  HealthInfo,
  MonitoringPanelAnswer,
  MonitoringPanelRequest,
  OpenAnswer,
  OpenContext,
  ProviderImpl,
  ResultSource,
  RowBatch,
  TreeAnswer,
  TreeRequest,
} from "@libredb/provider-sdk/calls";
import { readerSource, rowsSource } from "@libredb/provider-sdk/calls";
import { kernelFailure, LibreDBQueryError, toThrown } from "./errors";
import { type LibreDBRows, LibreDBSession } from "./session";

/**
 * The whole milliseconds left until the call's deadline, at least one: the contract promises the deadline in epoch
 * milliseconds and no whole number, and the session's budget check takes a positive integer.
 */
function remainingMs(ctx: CallContext): number {
  return Math.max(1, Math.floor(ctx.deadline - Date.now()));
}

/** A command's rows as the contract's one result: held whole, or read a part at a time as Studio asks for them. */
function executeAnswer(answer: LibreDBRows, executionTimeMs: number): ExecuteAnswer {
  const { fields, values, rowCount, read, pageApplied = false } = answer;
  const columns = fields.map((name) => ({ name }));
  const source = read === undefined ? rowsSource(columns, values, rowCount) : readSource(columns, read);
  return { results: [source], warnings: [], executionTimeMs, pageApplied };
}

/** The result whose parts `read` answers. A part that fails is refused as the command itself would have been. */
function readSource(columns: readonly Column[], read: () => RowBatch): ResultSource {
  return readerSource(columns, {
    async read() {
      try {
        return read();
      } catch (error) {
        throw toThrown(kernelFailure(error));
      }
    },
    async close() {},
  });
}

async function open(ctx: OpenContext): Promise<OpenAnswer<LibreDBSession>> {
  try {
    return { handle: LibreDBSession.open(ctx) };
  } catch (error) {
    throw toThrown(error);
  }
}

async function close(session: LibreDBSession): Promise<void> {
  session.close();
}

async function execute(session: LibreDBSession, request: ExecuteRequest, ctx: CallContext): Promise<ExecuteAnswer> {
  try {
    const started = performance.now();
    const rows =
      request.readOnly === undefined
        ? session.query(request.statement, request.page)
        : session.queryReadOnly(
            request.statement,
            { ...request.readOnly.budget, timeoutMs: remainingMs(ctx) },
            request.readOnly.mode !== undefined && request.readOnly.mode !== "execute",
          );
    return executeAnswer(rows, Math.round(performance.now() - started));
  } catch (error) {
    throw toThrown(error);
  }
}

async function tree(session: LibreDBSession, request: TreeRequest): Promise<TreeAnswer> {
  try {
    switch (request.action) {
      case "containers":
        return { containers: session.listContainers() };
      case "count":
        return { counts: session.countObjects(request.container) };
      case "list":
        return { objects: session.listObjects(request.container, request.kind) };
      case "describe":
        return { detail: session.describeObject(request.path, request.kind) };
      case "describeMany":
        return session.describeObjects(request.container, request.kind, request.limit);
    }
  } catch (error) {
    throw toThrown(error);
  }
}

/**
 * One panel's answer: the overview, tables, indexes and storage panels, the four the manifest offers. Studio never asks
 * for a panel the manifest declares not offered (`facets.monitoring`); the sessions panel keeps the legacy provider's
 * own refusal of it, and the performance and slow query panels, which the legacy provider answered empty without
 * reading anything, are refused by name.
 */
async function panel(session: LibreDBSession, request: MonitoringPanelRequest): Promise<MonitoringPanelAnswer> {
  try {
    switch (request.panel) {
      case "overview":
        return { overview: session.getOverview() };
      case "tables":
        return { tables: session.getTableStats() };
      case "storage":
        return { storage: session.getStorageStats() };
      case "activeSessions":
        return session.getActiveSessions();
      case "indexes":
        return { indexes: session.getIndexStats() };
      default:
        throw new LibreDBQueryError(`LibreDB offers no ${request.panel} panel`);
    }
  } catch (error) {
    throw toThrown(error);
  }
}

async function health(session: LibreDBSession): Promise<HealthInfo> {
  try {
    return session.getHealth();
  } catch (error) {
    throw toThrown(error);
  }
}

/** The implementation the package's record serves. */
export function libredbProviderImpl(): ProviderImpl<LibreDBSession> {
  return {
    open,
    close,
    health,
    console: { execute },
    objects: { tree },
    monitoring: { panel },
  };
}
