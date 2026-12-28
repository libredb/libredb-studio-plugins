/**
 * gNMI's provider implementation: which read each call makes. The client, the paths, the rows and the errors live in
 * their own modules.
 *
 * It only reads, and that is structural: the client holds Capabilities, Get and Subscribe ONCE, its descriptor has no
 * Set, and no call here can ask for one. The driver is reached through one literal `import("./wire")` at the open, so
 * importing the package's entry loads no gRPC code.
 */
import type {
  CallContext,
  DatabaseObject,
  DatabaseOverview,
  HealthInfo,
  KindCount,
  ObjectDetail,
  OpenAnswer,
  OpenContext,
  ProviderImpl,
  TreeAnswer,
  TreeRequest,
} from "@libredb/provider-sdk/calls";
import { connectionCautions } from "./check";
import { HEALTH_MS } from "./constants";
import { GnmiFailure, RequestRefusal, toThrown } from "./errors";
import { execute } from "./execute";
import { keyScanPage } from "./key-scan";
import { emptyReason, readLevel } from "./levels";
import { checkCredential, openSession } from "./open";
import { segment, visible } from "./paths";
import { type GnmiSession, stepTime } from "./session";
import { sourceOf } from "./source";

const KEYS_PANEL =
  "Nodes below the top level are listed by the Keys panel, one level at a time. Open a node and use Browse Keys.";
const NO_INDEXES = "gNMI data has no indexes.";

async function open(ctx: OpenContext): Promise<OpenAnswer<GnmiSession>> {
  const wire = await import("./wire");
  const options = wire.readConnectionOptions(ctx);
  const client = wire.createGnmiClient(options);
  try {
    const session = await openSession(client, options, ctx);
    const user = options.metadata["username"];
    return {
      handle: session,
      ...(session.served === undefined ? {} : { serverVersion: visible(session.served.version) }),
      ...(user === undefined ? {} : { engineUser: user }),
    };
  } catch (error) {
    client.close();
    throw error;
  }
}

/** The top-level nodes, and why some are missing where the target's answer was cut. */
async function rootNodes(session: GnmiSession, ctx: CallContext) {
  const level = await readLevel(session, [], ctx);
  const { names, incomplete } = level;
  session.rootNodes = names.length;
  const objects = names.map(({ element }): DatabaseObject => {
    const name = segment(element);
    return { path: [name], name, kind: "node" };
  });
  return { objects, incomplete, empty: emptyReason(level) };
}

async function countNodes(session: GnmiSession, ctx: CallContext): Promise<KindCount> {
  try {
    const { objects, incomplete, empty } = await rootNodes(session, ctx);
    if (objects.length === 0) return { unavailable: empty };
    return incomplete === undefined
      ? { count: objects.length }
      : { count: objects.length, sampledFrom: incomplete.part };
  } catch (error) {
    // A refused or late read speaks for this listing alone; a lost connection or credential speaks for all and rises.
    if (error instanceof GnmiFailure && (error.kind === "query" || error.kind === "timeout")) {
      return { unavailable: error.message };
    }
    throw error;
  }
}

/** A node's shape is what its value holds; gNMI states no columns, and a model's text is not served. */
function describe(path: readonly string[]): ObjectDetail {
  return { path: [...path], columns: [], indexes: { unavailable: NO_INDEXES }, foreignKeys: [] };
}

function requireNode(kind: string): void {
  if (kind !== "node") throw new RequestRefusal("keys-panel", KEYS_PANEL);
}

async function tree(session: GnmiSession, request: TreeRequest, ctx: CallContext): Promise<TreeAnswer> {
  switch (request.action) {
    case "containers":
      return { containers: [] };
    case "count":
      return { counts: { node: await countNodes(session, ctx) } };
    case "list":
      requireNode(request.kind);
      return { objects: (await rootNodes(session, ctx)).objects };
    case "describe":
      return { detail: describe(request.path) };
    case "describeMany": {
      requireNode(request.kind);
      const { objects } = await rootNodes(session, ctx);
      const taken = objects.slice(0, request.limit ?? objects.length);
      const details = taken.map(({ path }) => describe(path));
      return taken.length === objects.length
        ? { details }
        : { details, truncated: { limit: taken.length, reason: "This listing was cut to the limit asked for." } };
    }
  }
}

/** The open's check, sent again: a health answer says what was proved now and not what was true at the open. */
async function health(session: GnmiSession, ctx: CallContext): Promise<HealthInfo> {
  const started = performance.now();
  const { client, options, encoding } = session;
  const proof = await checkCredential(client, options, encoding, stepTime(ctx, HEALTH_MS));
  const described =
    proof === "accepted"
      ? "The target answered a read of its root."
      : "The target answers, but refused the form of the read that proves the credential.";
  return {
    databaseSize: "N/A",
    cacheHitRatio: "N/A",
    slowQueries: [],
    activeSessions: [],
    description: described,
    roundTripMs: Math.round(performance.now() - started),
  };
}

function overview(session: GnmiSession): DatabaseOverview {
  const { served, options } = session;
  const listed = visible(served?.encodings.join(", ") ?? "Not served");
  return {
    version: served === undefined ? "Not served" : visible(served.version),
    uptime: "N/A",
    maxConnections: 0,
    databaseSize: "N/A",
    tableCount: session.rootNodes,
    indexCount: 0,
    metrics: [
      { id: "levels", label: "Last level read with", value: session.levelWay ?? "None read yet" },
      { id: "encoding", label: "Encoding in use", value: session.encoding },
      { id: "encodings", label: "Encodings offered", value: listed.slice(0, 128) },
      { id: "models", label: "Models", value: served?.models ?? "Not served" },
      { id: "origin", label: "Path origin", value: options.pathOrigin === "" ? "None" : options.pathOrigin },
    ],
  };
}

/** `run`, its failure as the record throws it. */
async function answered<T>(run: () => Promise<T> | T): Promise<T> {
  try {
    return await run();
  } catch (error) {
    throw toThrown(error);
  }
}

export function gnmiProviderImpl(): ProviderImpl<GnmiSession> {
  return {
    open: (ctx) => answered(() => open(ctx)),
    close: (session) => answered(() => session.client.close()),
    health: (session, ctx) => answered(() => health(session, ctx)),
    console: {
      execute: (session, request, ctx) => answered(() => execute(session, request, ctx)),
      cancel: async (session, { runId }) => {
        const run = session.runs.get(runId);
        run?.abort();
        return { cancelled: run !== undefined };
      },
    },
    objects: {
      tree: (session, request, ctx) => answered(() => tree(session, request, ctx)),
      source: (session, request, ctx) => answered(() => sourceOf(session, request, ctx)),
      keyScan: (session, request, ctx) => answered(() => keyScanPage(session, request, ctx)),
    },
    monitoring: { panel: (session) => answered(() => ({ overview: overview(session) })) },
    testConnection: {
      check: (session, ctx) => answered(async () => ({ cautions: await connectionCautions(session, ctx) })),
    },
  };
}
