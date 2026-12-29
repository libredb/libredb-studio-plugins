/**
 * The provider's record for Microsoft Access: one file, only read. A session holds the path, the password and the runs
 * that are out, and nothing of the file: no descriptor, no page and no key. Each request opens the file anew and reads
 * it in a process of its own (child.ts), so a file that was replaced is read as it is now, and Access can be used
 * beside Studio.
 */
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  type CallContext,
  CallRefusalError,
  type ExecuteAnswer,
  type ExecuteRequest,
  type MonitoringPanelAnswer,
  type OpenAnswer,
  type OpenContext,
  type ProviderImpl,
  type TreeAnswer,
  type TreeRequest,
} from "@libredb/provider-sdk/calls";
import type { ReaderHost } from "./child";
import { readConnectionOptions } from "./connection-options";
import { toThrown } from "./errors";
import { runStatement } from "./execute";
import { ACCESS_97, withAccessFile } from "./files";
import { type Limits, LIMITS } from "./limits";
import { readHealth, readOverview } from "./monitoring";
import { countObjects, describeAll, describeOne, listObjects, readSource } from "./objects";
import { createReaders, type Readers } from "./readers";
import { createRuns, type Runs } from "./runs";
import { createTurns } from "./turns";

export interface MsaccessSession {
  readonly path: string;
  readonly readers: Readers;
  readonly runs: Runs;
}

export interface MsaccessProviderOptions {
  /** The reader's program. The bundle finds it beside itself; a test hands in the one it built. */
  readonly program?: string;
  readonly limits?: Partial<Limits>;
}

/**
 * The reader's program beside the bundle, by its real path: Node's permission model compares the path a program is
 * read by, and a package that is installed behind a symbolic link is read by the one the link leads to.
 */
const ownProgram = (): string => realpathSync.native(fileURLToPath(new URL("./reader.mjs", import.meta.url)));

async function told<T>(work: () => T | Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    throw toThrown(error);
  }
}

function tree({ readers }: MsaccessSession, request: TreeRequest, ctx: CallContext): Promise<TreeAnswer> {
  return told<TreeAnswer>(async () => {
    switch (request.action) {
      case "containers":
        return { containers: [] };
      case "count":
        return { counts: await countObjects(readers, ctx, request.container) };
      case "list":
        return { objects: await listObjects(readers, ctx, request.container, request.kind) };
      case "describe":
        return { detail: await describeOne(readers, ctx, request.path, request.kind) };
      case "describeMany":
        return describeAll(readers, ctx, request);
    }
  });
}

async function panel(
  { path, readers }: MsaccessSession,
  name: string,
  ctx: CallContext,
): Promise<MonitoringPanelAnswer> {
  // The host sends only a panel the manifest offers, so another one is a caller that skipped that check.
  if (name !== "overview") throw new CallRefusalError([{ rule: "request-panel-not-offered", pointer: "/panel" }]);
  return { overview: await told(() => readOverview(readers, ctx, path)) };
}

async function execute(
  { readers, runs }: MsaccessSession,
  { statement, page, runId }: ExecuteRequest,
  ctx: CallContext,
): Promise<ExecuteAnswer> {
  const started = performance.now();
  const answer = await told(() => runStatement({ readers, runs, statement, page, runId }, ctx));
  return { ...answer, executionTimeMs: Math.round(performance.now() - started) };
}

export function msaccessProviderImpl({ program, limits }: MsaccessProviderOptions = {}): ProviderImpl<MsaccessSession> {
  const bounds: Limits = { ...LIMITS, ...limits };
  const turns = createTurns(bounds.readers);

  async function open(ctx: OpenContext): Promise<OpenAnswer<MsaccessSession>> {
    const options = readConnectionOptions(ctx);
    const host: ReaderHost = { program: program ?? ownProgram(), turns, limits: bounds };
    const version = withAccessFile(options.path, (file) => file.version);
    const readers = createReaders(host, options);
    const { linked } = await readers.look(ctx, { op: "open" });
    return {
      handle: { path: options.path, readers, runs: createRuns() },
      serverVersion: version,
      cautions: [
        ...(version === ACCESS_97 ? [{ id: "access-97-text" }] : []),
        ...(linked === 0 ? [] : [{ id: "linked-tables", values: { tables: linked } }]),
      ],
    };
  }

  return {
    open: (ctx) => told(() => open(ctx)),
    close: ({ readers }) => readers.close(),
    health: ({ path }) => told(() => readHealth(path)),
    console: {
      execute,
      cancel: async ({ runs }, { runId }) => ({ cancelled: await runs.cancel(runId) }),
    },
    objects: {
      tree,
      source: ({ readers }, { path, kind }, ctx) => told(() => readSource(readers, ctx, path, kind)),
    },
    monitoring: { panel: (session, request, ctx) => panel(session, request.panel, ctx) },
  };
}
