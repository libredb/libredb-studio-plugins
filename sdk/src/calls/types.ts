/**
 * The provider contract's calls (CONTRACT.md, "5. Calls"): the shapes the host passes a provider
 * package's implementation and the shapes it answers.
 *
 * The host calls the implementation in its own process, as async functions. Every request and answer is data in the
 * value codec's domain (`@libredb/provider-sdk/values`), except the session handle `open` answers, which is the
 * package's own and which the host never reads.
 *
 * The SDK declares each shape the contexts and the object tree share with Studio's own source (`TlsSettings`,
 * `EgressDecision`, `TrustMaterial`, `PoolSettings`, `TunnelFarEnd`, and the tree's `Container`,
 * `DatabaseObject`, `KindCount`, `ObjectDetail` and the shapes they hold, the source document `ObjectSourceDocument`
 * and the shapes it holds, the maintenance run's answer and the
 * maintenance preview, the monitoring panels' answers and the pool statistics, the health answer, and the object edit's
 * members, its plan answer less the identity Studio writes and its outcomes less the duration Studio measures) itself,
 * because a package imports nothing from Studio; a census in Studio's tests holds each one mutually assignable with
 * Studio's type.
 */
import type {
  AgentCalls,
  AgentReading,
  AgentReadingRefusal,
  ConsoleCalls,
  EngineId,
  ExecuteRequestField,
  FacetOffer,
  FieldName,
  MaintenanceCalls,
  MaintenanceOperation,
  MonitoringCalls,
  MonitoringPanels,
  ObjectKindId,
  ObjectsCalls,
  ProviderManifest,
  TestConnectionCalls,
  TlsMode,
} from "../manifest/manifest-types.generated";
import type { ComposedMaintenance } from "../manifest/compose";
import type { SessionState } from "../errors";
import type { SocketEgress } from "./egress";
import type { EnvReader } from "./env";
import type { ProviderFunctions } from "./functions";
import type { SparseEncoding, VectorDType, VectorKind } from "../vector/types";

/** The provider contract this SDK's calls serve, the one the manifest schema names. */
export const PROVIDER_CONTRACT = "0.1" satisfies ProviderManifest["contract"];

/**
 * The optional console facets, the keys of `$defs/consoleCalls` other than `execute`, in schema order. Each is the path
 * to its function under the implementation's `console`, and the manifest's `calls.console` declares each as offered or
 * not.
 */
export const CONSOLE_FACETS = Object.freeze(["cancel", "endScope", "transaction"] as const) satisfies readonly Exclude<
  keyof ConsoleCalls,
  "execute"
>[];

export type ConsoleFacet = (typeof CONSOLE_FACETS)[number];

/**
 * The actions a `console.transaction` request names: open a transaction on the session, commit it, roll it back, or
 * read the session state, which changes nothing.
 */
export const TRANSACTION_ACTIONS = Object.freeze(["begin", "commit", "rollback", "state"] as const);

export type TransactionAction = (typeof TRANSACTION_ACTIONS)[number];

/**
 * The optional object facets, the keys of `$defs/objectsCalls`, in schema order. Each is the path to its function under
 * the implementation's `objects`, and the manifest's `calls.objects` declares each as offered or not; `keyScan`,
 * `edit`, `content` and `upload`, added to the schema later, may be left out, which reads as not offered.
 */
export const OBJECTS_FACETS = Object.freeze([
  "tree",
  "source",
  "keyScan",
  "edit",
  "content",
  "upload",
] as const) satisfies readonly (keyof ObjectsCalls)[];

export type ObjectsFacet = (typeof OBJECTS_FACETS)[number];

/**
 * The actions an `objects.edit` request names: plan an edit of one part from the reader's text, read the text the part
 * holds now, and apply a plan Studio sealed.
 */
export const EDIT_ACTIONS = Object.freeze(["plan", "current", "apply"] as const);

export type EditAction = (typeof EDIT_ACTIONS)[number];

/**
 * The actions an `objects.content` request names: state the size and the revision of one object's stored bytes, and
 * read one range of that revision.
 */
export const CONTENT_ACTIONS = Object.freeze(["stat", "read"] as const);

export type ContentAction = (typeof CONTENT_ACTIONS)[number];

/**
 * The actions an `objects.upload` request names: look at what a file would replace; put a file whole; and, for a file
 * one part cannot hold, begin an upload in parts, put one part, finish the object from its parts, and abort the upload.
 */
export const UPLOAD_ACTIONS = Object.freeze(["look", "whole", "begin", "part", "finish", "abort"] as const);

export type UploadAction = (typeof UPLOAD_ACTIONS)[number];

/**
 * The actions an `objects.tree` request names: list the containers under a parent, count each kind's objects in one
 * container, list one kind's objects in one container, describe one object, and describe every object of one kind in
 * one container in one read.
 */
export const TREE_ACTIONS = Object.freeze(["containers", "count", "list", "describe", "describeMany"] as const);

export type TreeAction = (typeof TREE_ACTIONS)[number];

/**
 * The maintenance facets, the keys of `$defs/maintenanceCalls`, in schema order. Each is the path to its function under
 * the implementation's `maintenance`, and the manifest's `calls.maintenance` declares each as offered or not.
 */
export const MAINTENANCE_FACETS = Object.freeze([
  "run",
  "preview",
] as const) satisfies readonly (keyof MaintenanceCalls)[];

export type MaintenanceFacet = (typeof MAINTENANCE_FACETS)[number];

/** The maintenance operations, `$defs/maintenanceOperation`, in schema order: the vocabulary an engine's list names. */
export const MAINTENANCE_OPERATIONS = Object.freeze([
  "vacuum",
  "analyze",
  "reindex",
  "kill",
  "optimize",
  "check",
  "compact",
  "defragment",
  "disarm",
  "load",
  "release",
] as const) satisfies readonly MaintenanceOperation[];

/**
 * The monitoring facets, the keys of `$defs/monitoringCalls`, in schema order. Each is the path to its function under
 * the implementation's `monitoring`, and the manifest's `calls.monitoring` declares each as offered or not.
 */
export const MONITORING_FACETS = Object.freeze([
  "panel",
  "poolStats",
] as const) satisfies readonly (keyof MonitoringCalls)[];

export type MonitoringFacet = (typeof MONITORING_FACETS)[number];

/**
 * The Test Connection facets, the keys of `$defs/testConnectionCalls`, in schema order. Each is the path to its function
 * under the implementation's `testConnection`, and the manifest's `calls.testConnection` declares each as offered or
 * not; the segment, added to the schema later, may be left out, which reads as no facet offered.
 */
export const TEST_CONNECTION_FACETS = Object.freeze([
  "check",
] as const) satisfies readonly (keyof TestConnectionCalls)[];

export type TestConnectionFacet = (typeof TEST_CONNECTION_FACETS)[number];

/**
 * The agent facets, the keys of `$defs/agentCalls`, in schema order. Each is the path to its function under the
 * implementation's `agent`, and the manifest's `calls.agent` declares each as offered or not; the segment, added to
 * the schema later, may be left out, which reads as no facet offered.
 */
export const AGENT_FACETS = Object.freeze(["reading"] as const) satisfies readonly (keyof AgentCalls)[];

export type AgentFacet = (typeof AGENT_FACETS)[number];

/**
 * The call that serves each agent reading, `$defs/agentReading`, in schema order: the monitoring panel of
 * `$defs/monitoringPanels` whose `monitoring.panel` call reads it, or null for `health`, which the mandatory health
 * call serves. An engine's reading is admitted where that call is offered.
 */
export const AGENT_READING_PANELS = Object.freeze({
  sessions: "activeSessions",
  "slow-queries": "slowQueries",
  "table-stats": "tables",
  "index-stats": "indexes",
  storage: "storage",
  health: null,
} as const) satisfies Readonly<Record<AgentReading, keyof MonitoringPanels | null>>;

/** The optional request fields of console execute, `$defs/executeRequestField`, in schema order. */
export const EXECUTE_REQUEST_FIELDS = Object.freeze([
  "params",
  "offset",
  "readOnly",
  "plan",
] as const) satisfies readonly ExecuteRequestField[];

/**
 * The modes of a read-only execute: `execute` runs the statement and answers its rows, and
 * `estimate-plan` answers the engine's estimated plan for it, never running it, or refuses. A request without a mode
 * executes the statement.
 */
export const READ_ONLY_MODES = Object.freeze(["execute", "estimate-plan"] as const);

export type ReadOnlyMode = (typeof READ_ONLY_MODES)[number];

/** What every call is given beside its request. */
export interface CallContext {
  /**
   * When the call must have answered: one absolute time, in epoch milliseconds on the clock `Date.now()` reads, which
   * every step of the call consumes.
   */
  readonly deadline: number;
  /** Aborts when the deadline passes or the caller goes. */
  readonly signal: AbortSignal;
  /** The package's declared environment, read through the host. */
  readonly env: EnvReader;
  /**
   * The host's socket egress service, through which the package resolves each host it dials. Studio's host passes it
   * on every call; a context without it is one another host or a test built, and the package dials nothing under it.
   */
  readonly socketEgress?: SocketEgress;
  /**
   * The billed-read allowance of the agent run, or of the single call, the call belongs to. Studio's host passes it on
   * a read-only execute and an agent reading whose caller carries one, and on each tree call of an agent run's
   * grounding walk; every other context carries none.
   */
  readonly readAllowance?: ReadAllowance;

  /**
   * The version of Studio the call runs in, as its build reports it, data like the deadline. Studio's host passes it on
   * every call when its build reports a version; a context without it is one another host or a test built, or one of a
   * build that reports no version, and the package then names no version.
   */
  readonly studioVersion?: string;
}

/**
 * The host's billed-read allowance service (`CallContext.readAllowance`): the ledger of what one agent run, or one call
 * that has no run, may spend on an engine that bills every read. The unit is the engine's billed read.
 *
 * A package charges BEFORE it sends a request, with what the request may cost at most, so a read past the allowance is
 * refused without being sent. `charge` is synchronous, so a package keeps its own check of `spent()` and its charge in
 * one synchronous block, which no other statement of the run can split.
 */
export interface ReadAllowance {
  /** The billed reads spent so far, what the run spent before this call included. */
  spent(): number;
  /**
   * Spends `units` billed reads, or refuses the whole charge and spends nothing. The refusal it throws is the host's,
   * which the package passes on unchanged, so Studio answers it as its own; a package never constructs one.
   *
   * @throws {RangeError} When `units` is no positive whole number, the package's own defect.
   */
  charge(units: number): void;
}

/**
 * The connection's TLS settings, as the connection holds them. `mode` is typed as one of the provider contract's TLS
 * modes; that the engine's declaration lists it is not yet held on every path, and the test-connection route and the
 * storage writes do not yet hold a mode to the contract's modes either (backlog D790).
 */
export interface TlsSettings {
  readonly mode: TlsMode;
  readonly caCert?: string;
  readonly clientCert?: string;
  readonly clientKey?: string;
  readonly rejectUnauthorized?: boolean;
}

/** Core's egress decision: whether private hosts are blocked, and whether that is the documented default. */
export interface EgressDecision {
  readonly blocksPrivateHosts: boolean;
  readonly source: "default" | "set";
}

/** Core's trust material: the certificates the operator added to the trust store, never the file they came from. */
export interface TrustMaterial {
  readonly certificates: readonly string[];
}

/** The pool a session opens, with core's defaults filled in. */
export interface PoolSettings {
  readonly min: number;
  readonly max: number;
  /** Milliseconds an idle connection is kept. */
  readonly idleTimeout: number;
  /** Milliseconds a request waits for a connection. */
  readonly acquireTimeout: number;
}

/** Where core's SSH tunnel forwards to: the address the connection named before core rewrote `host` and `port`. */
export interface TunnelFarEnd {
  readonly host: string;
  readonly port: number;
}

/**
 * The files on the host the connection's host path fields name, as core admitted them, keyed by field name: an absolute
 * path per host path field the connection sets, each a field the engine declares for itself with no dialog and names in
 * its manifest's `connection.hostPathFields`. A field the connection leaves unset has no entry.
 */
export interface AdmittedHostPaths {
  readonly [field: string]: string | undefined;
}

/** One value of a connection field, as the connection holds it. */
export type ConnectionFieldValue = string | number | boolean | readonly string[];

/** The values of the contract's connection fields, keyed by field name; a field the connection does not set is absent. */
export type ContractFieldValues = { readonly [Field in FieldName]?: ConnectionFieldValue };

/**
 * The connection's values, keyed by the contract's field names and by the name of each field the engine declares for
 * itself (`connection.declaredFields` of its manifest); a field the connection does not set is absent.
 */
export type ConnectionFieldValues = ContractFieldValues & {
  readonly [declaredField: string]: ConnectionFieldValue | undefined;
};

/**
 * The values of the fields the engine declares for itself (`connection.declaredFields`), keyed by field name, each in
 * the form `ConnectionFieldValues` holds it; a field the connection does not set is absent. No contract field is one
 * of them, so no user name, password, host or connection string is. The type refuses one a literal states; a record
 * whose names the compiler does not know passes it, so a host builds the values with `confirmationConnection`.
 */
export type DeclaredFieldValues = { readonly [Field in FieldName]?: never } & {
  readonly [declaredField: string]: ConnectionFieldValue | undefined;
};

/** What the host decided the session may do. */
export interface OpenPolicy {
  /** Open the session under an execution profile's read-only boundary. */
  readonly readOnly: boolean;
  /**
   * Whether the session will be sent the statements a model or a caller wrote under that boundary, so a provider that
   * proves it at open does. A session opened with `readOnly` and not this is sent no statement but one the engine's own
   * SQL dialect composed.
   */
  readonly sendsStatements: boolean;
  /** Whether a statement may reach files and the network beyond the database's own. */
  readonly allowExternalFileAccess: boolean;
  /** The connection's read-only mode: refuse every write before anything is sent. */
  readonly refuseWrites: boolean;
  /**
   * The connection is an operator's seed, its `managed` flag exactly true. With `literalSeedFile` false the server side
   * wrote its credential text, the one case a provider may sign in with the server's own identity.
   */
  readonly managed: boolean;
  /**
   * The connection is a row of a seed file read in literal mode, which a platform writes from data its users control,
   * so it is never server-written, whatever `managed` says.
   */
  readonly literalSeedFile: boolean;
}

/** The most read roots Studio hands an open (`OpenContext.agentReadRoots`): a longer list is refused before the open. */
export const READ_ROOTS_MAX = 64;

/**
 * The most UTF-16 code units one read root Studio hands an open may hold, as `String.length` counts them: a longer root
 * is refused before the open.
 */
export const READ_ROOT_MAX_CHARACTERS = 1_024;

/** What `open` is given. */
export interface OpenContext extends CallContext {
  /** The engine, of those the manifest declares, the connection is opened as. */
  readonly engine: EngineId;
  /** The connection's id, the same across every session the host opens for it. */
  readonly connectionId: string;
  /** The id of the operator seed the connection came from, where it came from one. */
  readonly seedId?: string;
  /**
   * The connection's fields as the host rewrote them: a tunnel's local endpoint replaces `host` and `port` (for an
   * engine whose manifest states `connection.hostEndpoint`, `host` becomes the same endpoint URL at the tunnel's local
   * end, its scheme and path kept), and an agent credential replaces `user` and `password`.
   */
  readonly connection: ConnectionFieldValues;
  /**
   * Present only on the open of a connection's server session: the engine states `connection.serverLevel`, Studio
   * grants it, and the connection leaves the level's field and every field of the level's `alsoNamedBy` empty and names
   * no connection string. The session answers a top-level `containers` request with the server's databases, one
   * container each at level 0, none marked as the session's default, and refuses every other objects call; the host
   * sends each database's requests to a session opened with that database in the level's field, never with this member.
   * A session opened with it on a connection that sets one of those fields or names a connection string refuses the
   * open, since the host never sends one.
   */
  readonly serverLevel?: true;
  /**
   * Where the tunnel core opened forwards to; present only when the session runs through one. For an engine whose host
   * is an endpoint URL, the URL's host (an IPv6 literal without brackets) and port.
   */
  readonly tunnelFarEnd?: TunnelFarEnd;
  /**
   * The route of the connection's SSH tunnel, its switch, bastion and user length-framed; present only where a host
   * states it hands it, and never handed by Studio's host, where a package keys nothing on the route.
   */
  readonly tunnelRoute?: string;
  /**
   * The file a local-file engine opens, as core admitted it: an absolute path, or `:memory:`. The provider opens it and
   * resolves nothing itself; the `database` and `connectionString` fields stay as the connection holds them.
   */
  readonly admittedFile?: string;
  /** The files the connection's host path fields name, as core admitted them. */
  readonly admittedHostPaths?: AdmittedHostPaths;
  /**
   * The read roots the operator's seed declares for the connection (its `agentReadRoots`), as Studio checked their form:
   * a list of 1 to `READ_ROOTS_MAX` texts, each of 1 to `READ_ROOT_MAX_CHARACTERS` code units and not only white space.
   * Present exactly where Studio's grant of the engine holds agent mode and MCP to read roots, the session is opened
   * read-only (`policy.readOnly`) and the connection declares roots; absent on every other open, the editor's included.
   * A read-only session that is sent statements (`policy.sendsStatements`) of such an engine is never opened without
   * them. Studio checks their form only: what a root names, and which reads it bounds, is the provider's, which refuses
   * a root it cannot read.
   */
  readonly agentReadRoots?: readonly string[];
  /**
   * The absolute root of the state directory the package's manifest states (`runtime.stateDirectory`), as the host
   * resolved it at this open. The host creates nothing there; absent where the manifest states none.
   */
  readonly stateDirectory?: string;
  readonly tls?: TlsSettings;
  readonly egress: EgressDecision;
  /**
   * The host's metadata egress service: the lookup of the one cloud metadata server the package's manifest declares
   * (`runtime.metadataEndpoint`), which `socketEgress` refuses as every link-local address. Present exactly where
   * Studio's grant of the engine holds `metadataEndpoint`, the declared opt-in variable reads exactly `true`, and the
   * connection is an operator's seed whose credential text the server side wrote (`policy.managed` true and
   * `policy.literalSeedFile` false); absent on every other open. It answers only the declared host, the value of the
   * declared host variable where it is set, else the declared default host, under the open's egress decision with the
   * link-local refusal off, and refuses every other host with the host's sentence, so a package dials nothing else
   * through it. A package keeps it for its session as it keeps `socketEgress`; no later call carries it.
   */
  readonly metadataEgress?: SocketEgress;
  readonly trust: TrustMaterial;
  readonly policy: OpenPolicy;
  readonly pool?: PoolSettings;
  readonly timezone?: string;
  /**
   * The statement timeout the open's caller runs under, in whole milliseconds from 1 to 2,147,483,647
   * (`isStatementTimeout`), the role a legacy provider's query timeout had at its connect.
   *
   * A package bounds each wait of its connect on the server by the shorter of it and the open's time left, where its
   * engine's connect needs a bound; its timeout sentence names that bound where the sentence is its own, and a driver's
   * or legacy sentence it keeps may name none. A package that also keeps the value for its session's later calls
   * states so.
   *
   * It is no deadline: the host ends nothing at it, a connect of several waits may take longer than it in total, and it
   * may be longer than the time left, which `deadline` still ends.
   *
   * Absent on a context another host or a test built, and on an open whose caller states none; the package then bounds
   * its connect by the time left alone.
   */
  readonly statementTimeoutMs?: number;
  /**
   * The query timeout an operator set on the connection, in the whole milliseconds `statementTimeoutMs` takes: present
   * only where one is set, so a package that waits less than a call's time of its own accord, as one whose server may
   * answer with silence does, can wait as long as the operator asked. `statementTimeoutMs` cannot say it, since Studio's
   * default stands there where no operator set one.
   */
  readonly operatorQueryTimeoutMs?: number;
}

/**
 * For one maintenance operation a provider measured at open, the placements its server accepts: on a row, over the
 * whole database, or neither.
 */
export interface MaintenanceAccepted {
  readonly operation: MaintenanceOperation;
  readonly perEntity: boolean;
  readonly global: boolean;
}

/**
 * The maintenance an engine declares: the two maintenance members of its facets, the list and the specs, composed at
 * their none where the facets leave them out (`composeMaintenance` in ../manifest/compose.ts).
 */
export type EngineMaintenance = ComposedMaintenance;

/**
 * What a session answers narrower than its manifest's `calls`: a closed object at the paths of `calls`, every key
 * optional, every value a subset of the declared one. A key left out keeps the declared value. A later surface adds its
 * own top-level key: `maintenance` holds the placements the session's server accepts, one item for each operation the
 * provider measured, which only withdraw what the session's engine declares, `runsStatements` states where the
 * session's statements run, `explain` states the plan grammar the session's server accepts, `objectKinds` names the
 * open-named object kinds the session serves, and `transactionalDdl` withdraws the guarantee that DDL rolls back with
 * its enclosing transaction.
 */
export interface Refinement {
  readonly calls?: {
    readonly console?: {
      readonly execute?: { readonly honours: readonly ExecuteRequestField[] };
      readonly cancel?: FacetOffer;
      readonly endScope?: FacetOffer;
      readonly transaction?: FacetOffer;
    };
    readonly objects?: {
      readonly tree?: FacetOffer;
      readonly source?: FacetOffer;
      readonly keyScan?: FacetOffer;
      readonly edit?: FacetOffer;
      readonly content?: FacetOffer;
      readonly upload?: FacetOffer;
    };
    readonly maintenance?: {
      readonly run?: FacetOffer;
      readonly preview?: FacetOffer;
    };
    readonly monitoring?: {
      readonly panel?: FacetOffer;
      readonly poolStats?: FacetOffer;
    };
  };
  readonly maintenance?: readonly MaintenanceAccepted[];
  /**
   * That the session's statements run on the host's own thread, so the host answers no other request while one of them
   * runs; `"on-host-thread"` is the member's one value, and a session whose statements run elsewhere leaves the member
   * out. It withdraws no call and offers none: a session that cannot cancel a statement also withdraws
   * `calls.console.cancel`. The host answers it to the editor, which then offers no control that waits on a running
   * statement.
   */
  readonly runsStatements?: "on-host-thread";
  /**
   * The explain format the provider measured at open, where the engine's servers do not all accept one plan grammar:
   * one of the formats the engine declares, its `editor.explainFormat` or one of its `editor.explainFormatAlternatives`,
   * written as the manifest writes an explain format; or null where the session's server accepts none, which withdraws
   * Explain for the session. Left out, the declared explain format stands. Studio builds the session's plans in the
   * format it states.
   */
  readonly explain?: string | null;
  /**
   * The kinds the session's server has among the ones its engine's object model states as served only where the open
   * names them (`servedWhereOpenNames`), each once, by its id, where the engine's servers do not all have the same
   * kinds. Left out, or empty, the session serves only the kinds every session serves. Studio's object tree, search,
   * counts, listings, descriptions and source reads of the session then take the kinds it names.
   */
  readonly objectKinds?: readonly ObjectKindId[];
  /**
   * That the session cannot guarantee that DDL participates in and can be rolled back with its enclosing transaction,
   * including where the provider cannot reliably establish that guarantee; `"not-guaranteed"` is the member's one
   * value. Left out, existing manifest behaviour remains unchanged, and absence does not independently assert that
   * transactional DDL is guaranteed. It withdraws no call and grants no capability: `calls.console.transaction` stays
   * independent, so ordinary transactions remain offered unless withdrawn separately. Consumers must not promise DDL
   * rollback from static manifest declarations alone when this member is stated.
   */
  readonly transactionalDdl?: "not-guaranteed";
}

/**
 * What `open` answers: the session handle, which the host never reads, the server's version where it reports one, a
 * refinement where the session answers less than the manifest declares, the engine principal the session acts as
 * where the provider can name one, and the cautions that apply to the connection where its engine declares any.
 */
export interface OpenAnswer<Handle> {
  readonly handle: Handle;
  readonly serverVersion?: string;
  readonly refine?: Refinement;
  /**
   * The engine principal the session acts as, a user name and never any part of a secret, which the maintenance audit
   * row names.
   */
  readonly engineUser?: string;
  /**
   * The cautions of the engine's declaration that apply to the connection, each named by its id with the counts its
   * declaration states, in the order Studio shows them. Only Test
   * Connection reads them, showing each declared sentence with its counts; an open for any other caller may answer them,
   * and nothing reads them there.
   */
  readonly cautions?: readonly OpenCaution[];
}

/** One caution an open names: the id of a caution its engine declares, and a count for each value that caution states. */
export interface OpenCaution {
  readonly id: string;
  /** Each value the caution declares, by its name: an integer from 0 to 2^31 - 1; absent where it declares none. */
  readonly values?: Readonly<Record<string, number>>;
}

/** The page the host asks for, its bound resolved by the host: a limit and an offset, or every row. */
export type PageBound = { readonly limit: number; readonly offset: number } | { readonly unlimited: true };

/** The most a read-only execute may answer: a count of rows and of UTF-8 JSON bytes of those rows. */
export interface ReadBudget {
  readonly maxRows: number;
  readonly maxBytes: number;
}

/**
 * A read-only execute: the statement runs on the session's read-only boundary, its answer within the
 * budget's rows and bytes or refused, never truncated, in the mode asked for. Its time is the call's deadline, so it
 * carries none of its own, and the billed-read allowance of the run it belongs to rides on the call's context
 * (`CallContext.readAllowance`), never in the request.
 */
export interface ReadOnlyExecute {
  readonly budget: ReadBudget;
  /** Absent: the statement executes. */
  readonly mode?: ReadOnlyMode;
}

/** What console execute is asked to run. */
export interface ExecuteRequest {
  readonly statement: string;
  /** The caller's name for this run, so `console.cancel` can name it. */
  readonly runId?: string;
  /** Bound parameter values, in the value codec's domain; sent only to a package that honours `params`. */
  readonly params?: readonly unknown[];
  /** A non-zero offset is sent only to a package that honours `offset`. */
  readonly page: PageBound;
  /** The session scope the statement runs in; sent only to a package that offers `console.endScope`. */
  readonly scope?: string;
  /**
   * The statement runs inside the transaction `console.transaction` opened on the session, on the transaction's own
   * connection; sent only to a package that offers `console.transaction`, and never with a `scope`. A statement sent
   * without it runs outside any transaction the facet opened.
   */
  readonly transaction?: true;
  /**
   * A read-only execute, sent only to a package that honours `readOnly`, and only to a session opened with
   * `policy.readOnly` and `policy.sendsStatements` both true, which takes no execute without it.
   */
  readonly readOnly?: ReadOnlyExecute;
  /**
   * The statement is planned and never run: the answer is the rows of the plan the engine reports for it, or a refusal
   * of a statement the engine cannot plan. Sent only to a package that honours `plan`, which Studio trusts never to run
   * a statement sent with it, as it trusts one that honours `readOnly` never to write.
   */
  readonly plan?: true;
}

/** A notice the engine attached to a statement it completed. */
export interface Warning {
  readonly message: string;
  readonly code?: number | string;
  readonly severity?: string;
}

/**
 * A column that holds vectors: their kind, element type, dimension and, for a sparse column, its cell encoding. The
 * host reads it as a closed record (`checkExecuteAnswer`) and refuses an answer whose shape is outside these types or
 * breaks the pairing `sparseEncoding` states, and the results grid draws a cell as a vector only under its column's
 * shape.
 */
export interface VectorColumnShape {
  readonly kind: VectorKind;
  readonly dtype: VectorDType;
  /**
   * Elements per vector, bits for a binary vector, and the size of one row for a multivector; null for a sparse
   * column and where the engine declares no dimension. A count otherwise: a non-negative safe integer.
   */
  readonly dimension: number | null;
  /** How a sparse cell is encoded: set on every sparse column and on no other. */
  readonly sparseEncoding?: SparseEncoding;
}

/** One column of a result: its name, unique in its result, its type as the engine spells it, and its vector shape. */
export interface Column {
  readonly name: string;
  readonly type?: string;
  readonly vector?: VectorColumnShape;
}

/** How much one batch may hold, and the pump's own row measure for the pull that asks for it. */
export interface BatchLimit {
  readonly maxRows: number;
  readonly maxBytes: number;
  /**
   * The size of `row`, as `encodedRowBytes` answers it, up to the page's byte limit, and one more than that limit for a
   * larger row, whose remaining cells it does not read: the pump's own measure for this pull, so a source sizes each
   * row it answers with it, and the pump measures no such row again. In a result that states `sparseRows`, an absent
   * cell is measured as `null`, so the size is `encodedRowBytes` of the row with `null` in each absent place. Called
   * after its pull answered, it throws.
   *
   * @throws {ValueCodecError} For a cell it reads that is outside the value codec's domain.
   * @throws {Error} When called after its pull answered, a defect of the source.
   */
  readonly measure: (row: readonly unknown[]) => number;
  /** Set by a host that reads `RowBatch.nextRowBytes`: a batch answered to any other pull states none. */
  readonly readsNextRowBytes?: true;
}

/**
 * One batch of rows, each positional under the result's columns, and whether the result has no row left. Each row is
 * exactly as wide as the columns; in a result that states `sparseRows`, a row's own cell whose value is `undefined` is
 * a member the row lacks.
 */
export interface RowBatch {
  readonly rows: readonly (readonly unknown[])[];
  readonly done: boolean;
  /**
   * The columns that come after all those the result had so far, each named as none of them is: a document read later
   * may have a member that none before it had. The rows of this batch and of every later one have a cell for each of
   * them, and the rows before lack them all. Only a result that states `sparseRows` adds any, with a batch that holds a
   * row.
   */
  readonly newColumns?: readonly Column[];
  /**
   * The size, in about as many bytes as the next pull's row will take, of a row that is large by itself
   * (`BATCH_MAX_BYTES` or more) and was not read yet: the next pull reads it, so the host first makes room for it.
   * Stated only where the pull asks for it (`BatchLimit.readsNextRowBytes`). Such a batch is not the last, and it may
   * hold no row, but not twice in a row.
   */
  readonly nextRowBytes?: number;
}

/**
 * The text of one cell that is a parsed JSON document: its row's place among the source's rows, its column's among the
 * source's columns and, after them, the ones its batches added, both counted from 0, and the document's text as the
 * engine sent it.
 */
export interface JsonCellText {
  readonly row: number;
  readonly column: number;
  readonly text: string;
}

/**
 * What a source says as it closes where its rows were still coming when `execute` answered, as those of a result read as
 * they are asked for (`readerSource`): what `execute` could not state yet, and that they were, where it has nothing to
 * say. A source that was whole by then answers nothing.
 */
export interface SourceEnd {
  /** The result's row count, of a source that states no `rowCount`: a write's affected rows, whatever rows were read. */
  readonly rowCount?: number;
  /** Each warning the engine sent after the ones `execute` answered, and none of those again. */
  readonly warnings?: readonly Warning[];
  /** How many results the statement had after the ones `execute` answered. */
  readonly laterResults?: number;
  /** Set when the provider ended the rows at a bound of its own, which `execute` could not say of rows still coming. */
  readonly boundApplied?: true;
  /**
   * The session state after a statement sent with `transaction`: `execute` answered the one while it ran, and a text of
   * several statements may have ended the transaction since.
   */
  readonly sessionState?: SessionState;
}

/** One result set, read in batches. */
export interface ResultSource {
  readonly columns: readonly Column[];
  /** The provider's own count of rows the statement returned or changed, never a recount. */
  readonly rowCount?: number;
  /**
   * Set when the result's rows are sparse, as documents are: a row's own cell whose value is `undefined` is then a
   * member the row lacks, which Studio leaves out of the row it answers, where a `null` cell stays a null member. A
   * result that does not set it has its `undefined` cell refused. `sparseRowsSource` states it.
   */
  readonly sparseRows?: true;
  /**
   * Set when the statement runs to its end however few of its rows the host reads: it has ended already, as one whose
   * rows are all in memory (`rowsSource`), or `close` waits for that end. Of each statement of a script before its last
   * Studio wants the first rows and all of its effect, so it closes such a source after them and reads any other to its
   * last row. Such a source states its `rowCount`, here or as it closes (`SourceEnd`), since Studio has not read the rows
   * it would count.
   */
  readonly runsWhole?: true;
  /**
   * The texts of the cells whose JSON document holds a number its parse changed (`parseChangesNumber`), row by row. Each
   * such cell stays the parsed document, and Studio shows and exports its text where it writes the document as text. A
   * result with no such cell states none.
   *
   * Studio walks them at most once, after the page's rows and after `close`, no further than the first text past the
   * page, and counts the ones it sends on, since they are outside a batch's bytes. So a source may make each text as
   * the walk asks for it and hold it in less room until then; some calls do not walk them at all, so a source must not
   * need the walk to let go of what it holds. Of a result read as it is asked for (`readerSource`), the walk has the
   * texts of the rows that were read.
   */
  readonly jsonTexts?: Iterable<JsonCellText>;
  next(limit: BatchLimit): Promise<RowBatch>;
  /**
   * Ends the result and lets go of all it holds; the host calls it once, whether or not the rows ran out. A statement
   * that is still running then is stopped only where nothing but its rows is left of it, as of a cursor; otherwise the
   * source waits for its end and keeps none of its rows.
   */
  close(): Promise<SourceEnd | void>;
}

/**
 * One figure a provider reports about a statement's run: a stable key, a label for people, its value (a number, or
 * text the provider formatted), and an optional unit and hint. The provider owns the labels, order and formatting.
 */
export interface QueryStat {
  /** A short stable name of the figure, unique in its list. */
  readonly key: string;
  /** What a person reads: the figure's label. */
  readonly label: string;
  /** The figure itself: a number, or text the provider formatted (a byte size, a duration). */
  readonly value: number | string;
  /** An optional unit shown after the value (`rows`, `bytes`), where the value is a plain number. */
  readonly unit?: string;
  /** An optional sentence shown beside the figure: what it measures, or that it is an estimate. */
  readonly hint?: string;
  /** Marks a figure drawn in the compact readout instead of only on hover; the list's order does not decide it. */
  readonly inline?: true;
}

/** What console execute answers. */
export interface ExecuteAnswer {
  /** One source per result set, in the engine's order. */
  readonly results: readonly ResultSource[];
  readonly warnings: readonly Warning[];
  /**
   * The milliseconds the statement took until `execute` answered. Of a result whose rows are still coming then, which
   * its source says as it closes (`SourceEnd`), the host adds what it waits for them and for that close.
   */
  readonly executionTimeMs: number;
  /**
   * Whether the session applied the page it was sent: the rows its first result answers start at the page's offset
   * and hold at most its limit, by whichever means, a statement rewritten to carry the bound or a cursor skipped to the
   * offset and stopped at the limit. False where the rows start at the first whatever the page, which then runs the
   * same at every offset. The host offers a next page only where this is true and the session honours `offset`.
   */
  readonly pageApplied: boolean;
  /** The provider's figures for the statement, in its order; absent where the engine reports none. */
  readonly stats?: readonly QueryStat[];
  /**
   * Set when the provider applied a bound of its own. Where only the end of a result whose rows are still coming tells
   * it, its source says so as it closes (`SourceEnd`).
   */
  readonly boundApplied?: true;
  /**
   * The session state after the statement; answered to every statement sent with `transaction`. Of one whose rows are
   * still being read, the state now, and its source says the one after it as it closes (`SourceEnd`).
   */
  readonly sessionState?: SessionState;
}

export interface CancelRequest {
  readonly runId: string;
}

/** Whether the engine stopped the run. */
export interface CancelAnswer {
  readonly cancelled: boolean;
}

export interface EndScopeRequest {
  readonly scope: string;
}

/** Whether the scope's session held an open transaction, which is then rolled back. */
export interface EndScopeAnswer {
  readonly openTransaction: "none" | "rolled-back";
}

/**
 * What `console.transaction` is asked to do. `begin` may require the server to report the transaction state, so a
 * provider that cannot read it refuses the begin rather than answer a state it guessed.
 */
export type TransactionRequest =
  | { readonly action: "begin"; readonly requireReportedState?: true }
  | { readonly action: Exclude<TransactionAction, "begin"> };

/**
 * The session state after a `console.transaction` call: `in-transaction`, an aborted transaction included,
 * `not-in-transaction`, or `unknown` when the provider cannot tell. Only `begin` may answer `stateReported`, whether the
 * server reported the transaction state.
 */
export interface TransactionAnswer {
  readonly sessionState: SessionState;
  readonly stateReported?: boolean;
}

/**
 * The console's calls. `execute` is mandatory; each optional facet is implemented exactly when the manifest's
 * `calls.console` offers it. Written as methods so an implementation over its own handle type is a
 * `ProviderImpl<unknown>` too: the handle is opaque to the host.
 */
export interface ConsoleImpl<Handle> {
  execute(handle: Handle, request: ExecuteRequest, ctx: CallContext): Promise<ExecuteAnswer>;
  cancel?(handle: Handle, request: CancelRequest, ctx: CallContext): Promise<CancelAnswer>;
  endScope?(handle: Handle, request: EndScopeRequest, ctx: CallContext): Promise<EndScopeAnswer>;
  transaction?(handle: Handle, request: TransactionRequest, ctx: CallContext): Promise<TransactionAnswer>;
}

/**
 * One container: its path, opaque and sent back exactly as answered, its name, its index into the engine's container
 * levels, whether the session is already in it where the engine says so, and the kinds it holds when it does not hold
 * every one.
 */
export interface Container {
  readonly path: readonly string[];
  readonly name: string;
  readonly level: number;
  readonly isSessionDefault?: boolean;
  readonly kinds?: readonly string[];
}

/** One piece of an object's key range the connection may read: one key, every key under a prefix, or a range. */
export type ObjectReadRange =
  { readonly key: string } | { readonly prefix: string } | { readonly start: string; readonly end: string };

/**
 * One object: its path, which addresses it, opaque and sent back exactly as answered, its name, which labels it, its
 * kind, the engine's word for a state a reader should act on, its counts where the engine has them, and the pieces of
 * its range the connection may read where they do not cover it.
 */
export interface DatabaseObject {
  readonly path: readonly string[];
  readonly name: string;
  readonly kind: string;
  readonly status?: string;
  readonly rowCount?: number;
  readonly sizeBytes?: number;
  readonly readRanges?: readonly ObjectReadRange[];
}

/**
 * The count of one kind in one container: a count, a count read from a bounded sample with the provider's sentence for
 * what bounded it, or the engine's sentence for a read that was refused.
 */
export type KindCount =
  | { readonly count: number }
  | { readonly count: number; readonly sampledFrom: string }
  | { readonly unavailable: string };

/** One column of an object, as Studio's object detail carries it. */
export interface ColumnSchema {
  readonly name: string;
  readonly type: string;
  readonly baseType?: string;
  readonly declaredType?: string;
  readonly nullable: boolean;
  readonly isPrimary: boolean;
  readonly defaultValue?: string;
  readonly defaultExpression?: string;
  readonly provenance?: "sampled";
  readonly projectable?: boolean;
}

/** The kinds of constraint that own an index. */
export type IndexConstraint = "primary-key" | "unique" | "foreign-key" | "exclusion";

/** One index of an object. Its columns are a mutable list, as Studio's own type has them. */
export interface IndexSchema {
  readonly name: string;
  readonly columns: string[];
  readonly unique: boolean;
  /**
   * The kind of the constraint that owns the index: the engine built the index for the constraint and holds it while the
   * constraint stands, so an index statement does not manage it. State it where the engine refuses to drop the index
   * while the constraint stands, or refuses to create an index of that name, or has no index statement that can name it.
   * Leave it out for an index that index statements create and drop, including a unique index the engine also reports
   * as a constraint. A detail lists an owned index so that its columns read as indexed and, where `unique`, as unique; a
   * reader that writes index statements leaves it out.
   */
  readonly constraint?: IndexConstraint;
}

/** One foreign key of an object. */
export interface ForeignKeySchema {
  readonly columnName: string;
  /** The referenced table as the engine's dialect spells it, which a person reads. */
  readonly referencedTable: string;
  /**
   * The referenced table's path, segment by segment, in the form of `ObjectDetail.path`, where the package can say it.
   * A spelling joined with dots cannot be split again, since a quoted name may hold a dot, so a reader that names the
   * table in a statement takes this path. Absent where the package does not read it.
   */
  readonly referencedPath?: readonly string[];
  readonly referencedColumn: string;
}

/** One exclusion constraint of an object: its name and its definition as the engine prints it. */
export interface ExclusionConstraintSchema {
  readonly name: string;
  readonly definition: string;
}

/**
 * One object's columns, indexes and foreign keys, its indexes the engine's sentence where the read was refused, and its
 * exclusion constraints where the engine has them.
 */
export interface ObjectDetail {
  readonly path: readonly string[];
  readonly columns: readonly ColumnSchema[];
  readonly indexes: readonly IndexSchema[] | { readonly unavailable: string };
  readonly foreignKeys: readonly ForeignKeySchema[];
  readonly exclusionConstraints?: readonly ExclusionConstraintSchema[];
}

/** Every object's detail of one kind in one container, and the bound that stopped the read short, when one did. */
export interface ObjectDetailBatch {
  readonly details: readonly ObjectDetail[];
  readonly truncated?: { readonly limit: number; readonly reason: string };
}

/** List the containers under `parent`, or at the top level when it is absent. */
export interface TreeContainersRequest {
  readonly action: "containers";
  readonly parent?: readonly string[];
}

/** Count each kind's objects in one container. */
export interface TreeCountRequest {
  readonly action: "count";
  readonly container: readonly string[];
}

/** List one kind's objects in one container. */
export interface TreeListRequest {
  readonly action: "list";
  readonly container: readonly string[];
  readonly kind: string;
}

/** Describe one object of one kind. */
export interface TreeDescribeRequest {
  readonly action: "describe";
  readonly path: readonly string[];
  readonly kind: string;
}

/**
 * Describe every object of one kind in one container in one read, at most `limit` of them when it is sent, each default
 * as SQL text when `defaultSql` is sent.
 */
export interface TreeDescribeManyRequest {
  readonly action: "describeMany";
  readonly container: readonly string[];
  readonly kind: string;
  readonly limit?: number;
  readonly defaultSql?: true;
}

/** What `objects.tree` is asked to do: one request per action, each with its own members. */
export type TreeRequest =
  TreeContainersRequest | TreeCountRequest | TreeListRequest | TreeDescribeRequest | TreeDescribeManyRequest;

/** What a `containers` request answers. */
export interface TreeContainersAnswer {
  readonly containers: readonly Container[];
  /**
   * Sent only on a top-level listing (no `parent`) that answers no container: the provider's sentence for why its
   * inventory cannot be listed without configuration the session lacks, completing "could be listed:". An engine with
   * no container level reads no top-level listing, so it is never asked.
   */
  readonly needsConfiguration?: string;
}

/** What a `count` request answers: each kind's count, keyed by the kind. */
export interface TreeCountAnswer {
  readonly counts: Readonly<Record<string, KindCount>>;
}

/** What a `list` request answers. */
export interface TreeListAnswer {
  readonly objects: readonly DatabaseObject[];
}

/** What a `describe` request answers. */
export interface TreeDescribeAnswer {
  readonly detail: ObjectDetail;
}

/**
 * What `objects.tree` answers, one form per action, each told apart by its keys: a `describeMany` request answers an
 * `ObjectDetailBatch`.
 */
export type TreeAnswer =
  TreeContainersAnswer | TreeCountAnswer | TreeListAnswer | TreeDescribeAnswer | ObjectDetailBatch;

/**
 * The form a request of action `A` answers: the one `checkTreeAnswer` holds the answer to, so a reader past that check
 * reads its action's member as typed.
 */
export type TreeAnswerOf<A extends TreeAction> = {
  readonly containers: TreeContainersAnswer;
  readonly count: TreeCountAnswer;
  readonly list: TreeListAnswer;
  readonly describe: TreeDescribeAnswer;
  readonly describeMany: ObjectDetailBatch;
}[A];

/** What a source text is: `complete` runs as given, and `partial` is a body or a bare statement that does not. */
export type ObjectSourceForm = "complete" | "partial";

/**
 * Where a source text came from: `stored`, the author's own text; `regenerated`, the engine rebuilding it from its
 * catalog; `rendered`, a structured definition the provider prints as text.
 */
export type ObjectSourceOrigin = "stored" | "regenerated" | "rendered";

/** Whether a readable part can be submitted back, and the engine's sentence where it cannot. */
export type ObjectPartEdit = { readonly offered: true } | { readonly offered: false; readonly reason: string };

/**
 * One part of an object's source document: a readable text with its language, form and origin, the bound that cut it
 * and whether it can be edited; the engine's sentence for a part it cannot read; or a neutral statement about the
 * object, the engine's sentence marked `statement`. Every text and sentence is filled, never empty or whitespace only.
 */
export type ObjectSourcePart =
  | {
      readonly id: string;
      readonly label: string;
      readonly text: string;
      readonly language: string;
      readonly form: ObjectSourceForm;
      readonly origin: ObjectSourceOrigin;
      readonly truncated?: { readonly limit: number; readonly reason: string };
      readonly edit?: ObjectPartEdit;
    }
  | { readonly id: string; readonly label: string; readonly unavailable: string }
  | { readonly id: string; readonly label: string; readonly unavailable: string; readonly statement: true };

/** One object's source document: the object's path and kind, as its request named them, and at least one part. */
export interface ObjectSourceDocument {
  readonly path: readonly string[];
  readonly kind: string;
  readonly parts: readonly [ObjectSourcePart, ...ObjectSourcePart[]];
}

/** Read the source document of the object `path` names, of kind `kind`. */
export interface SourceRequest {
  readonly path: readonly string[];
  readonly kind: string;
}

/**
 * One page of a walk of the engine's key space, under the shape the engine's object model states (`keyScan`): from
 * `cursor`, in the shape's spelling (`"0"` starts a walk), `count` keys, from 1 to the shape's `maxCount`, at most that
 * many or, under the shape's `count: "hint"`, about that many, and, where `pattern` is sent, only keys that begin with
 * it under the shape's prefix pattern, or that match it under its glob pattern, which the engine matches. An absent
 * pattern walks every key. The cursor is the one the previous page answered, sent back byte for byte; it crossed the
 * browser, so the package reads it as untrusted input: it parses it itself, refuses one it did not write, and takes
 * the walk's scope from `pattern` and `database` on every page, never from the cursor (`isKeyScanCursor` holds the
 * spellings). `level`, sent only as `true` and only to a shape that states `levels`, asks for one level of the key
 * space under the pattern instead of the walk of keys; its cursor is the one that level's previous page answered.
 * `database`, sent only as a non-negative safe integer and only to a shape that states `database: "numbered"`, names
 * the numbered database the page walks; a request that names none walks the database the session is in. Studio does
 * not hold the number to the databases the server has: the package reaches it inside its own session, under the
 * credential its open was handed, and refuses a number the server lacks in its own words.
 */
export interface KeyScanRequest {
  readonly cursor: string;
  readonly pattern?: string;
  readonly count: number;
  readonly level?: true;
  readonly database?: number;
}

/**
 * What one page of a key scan answers: the keys it read, each once, at most the request's count, or under the shape's
 * `count: "hint"` at most `ANSWER_LIST_MAX.keys`, and each beginning with its pattern under a prefix pattern (a glob
 * pattern is the engine's to match, and Studio does not hold a key to it); the cursor of the next page in the shape's
 * spelling, `"0"` where the walk reached its end and
 * nowhere else, which Studio hands back unchanged as the next request's and never reads; a short
 * descriptor of a key, by key, where the engine has one; the walk's total in the shape's `totalScope`, 0 under `none`
 * and a count under `database` and `walk`; under `database` alone, `clustered`, whether the keys and the total
 * describe one node of a clustered deployment, left out where the deployment did not say;
 * where the page read keys it left out, how many and why; and, where the engine cannot establish that the read is
 * complete, what it can say about it: `incomplete` where it can prove the read short and `unknown` otherwise, why the
 * read stopped, and each loss it can prove, every one a sentence. A page of a request that asks for a level also answers
 * `prefixes`, the folders one separator deeper than the pattern, an empty list where the level holds none; its keys
 * are the ones directly under the pattern, and keys and folders together are at most the request's count. A page of a
 * walk of keys answers no `prefixes`.
 */
export interface KeyScanAnswer {
  readonly keys: readonly string[];
  readonly prefixes?: readonly string[];
  readonly cursor: string;
  readonly types: Readonly<Record<string, string>>;
  readonly total: number;
  readonly clustered?: boolean;
  readonly skipped?: { readonly count: number; readonly reason: string };
  readonly readOutcome?: {
    readonly scope: "incomplete" | "unknown";
    readonly endReason: string;
    readonly provenLoss?: readonly string[];
  };
}

/**
 * How an edit's apply sends what it sends, as the preview names it and the audit records it: a closed list, so a
 * package names one of these and no other. Studio never branches on it.
 */
export type EditStrategy =
  | "guarded-atomic-batch"
  | "transactional-replace"
  | "replace-in-place-statement"
  | "replace-in-place-command"
  | "alter-in-place"
  | "temp-name-test-create";

/**
 * Where one piece of a step's text came from: text the package wrote, or the half-open range `start` to `end` of the
 * reader's text, in 0-based UTF-16 code units.
 */
export type EditSegment =
  | { readonly from: "provider"; readonly text: string }
  | { readonly from: "user"; readonly start: number; readonly end: number };

/**
 * One round trip of an apply: the text that is sent, which is authoritative, the language the preview highlights it
 * as, and the map of where each piece of it came from, laid end to end over the text exactly.
 */
export interface EditStep {
  readonly text: string;
  readonly language: string;
  readonly segments: readonly [EditSegment, ...EditSegment[]];
}

/**
 * What one apply sends: one or more statements, or one command whose payload carries the reader's text between the
 * literal tokens before it and, where present, after it. `payloadLabel` names the payload in the preview and is never
 * sent.
 */
export type EditUnit =
  | { readonly medium: "statement"; readonly steps: readonly [EditStep, ...EditStep[]] }
  | {
      readonly medium: "command";
      readonly name: string;
      readonly arguments: readonly string[];
      readonly payload: EditStep;
      readonly trailing?: readonly string[];
      readonly payloadLabel?: string;
    };

/**
 * A session setting a plan depends on, in the engine's own spelling: `asserted` is read at the plan and compared at
 * the apply, and never written; `pinned` is set for the apply's own round trip only.
 */
export type EditSessionPin =
  | { readonly mode: "asserted"; readonly setting: string; readonly value: string }
  | { readonly mode: "pinned"; readonly setting: string; readonly value: string };

/**
 * How an apply detects that the object moved since the plan read it: `guarded` closes the window, the compare and the
 * write one atomic unit; `compared` narrows it, the apply comparing in its own round trip; `unavailable` says the
 * package cannot produce a token, and why. `basis` names what the token is over.
 */
export type EditRevision =
  | {
      readonly check: "guarded";
      readonly token: string;
      readonly basis: string;
      readonly scope: "server" | "connection";
    }
  | {
      readonly check: "compared";
      readonly token: string;
      readonly basis: string;
      readonly scope: "server" | "connection";
    }
  | { readonly check: "unavailable"; readonly reason: string };

/**
 * The revision an apply request hands back: a `guarded` or `compared` one as the plan answered it, and an `unavailable`
 * one with no reason. A revision's reason is the package's words for the reader, which Studio may withhold from the
 * reader in its own sentence, so Studio hands no sentence back as the package's: the package knows the reason it gave.
 */
export type EditApplyRevision =
  Exclude<EditRevision, { readonly check: "unavailable" }> | { readonly check: "unavailable" };

/** A catalog surface and the value it answered, both as the engine spells them, the value never empty. */
export interface EditCatalogFact {
  readonly source: string;
  readonly observed: string;
}

/**
 * What a successful apply of a plan destroys besides the part it edits: a closed list, whose sentence Studio writes
 * from the class and the fact, so a package writes no prose for it.
 */
export type EditConsequenceClass =
  | "replaces-whole-container"
  | "destroys-sibling-part"
  | "destroys-overloads"
  | "destroys-index"
  | "destroys-comment"
  | "forks-object"
  | "transfers-security-principal"
  | "changes-module-semantics";

/** One consequence of an apply: its class and the catalog fact it was read from. */
export interface EditConsequence {
  readonly loses: EditConsequenceClass;
  readonly fact: EditCatalogFact;
}

/**
 * Why a plan was not built, or an apply was refused: the text names another object (`identity`), the session may not
 * write the object (`privilege`), the text is wrong (`definition`), a precondition the plan placed failed (`guard`),
 * or the engine will not do this at all (`unsupported`).
 */
export type EditRefusalClass = "identity" | "privilege" | "definition" | "guard" | "unsupported";

/**
 * Where a refusal points, in the reader's text: a 1-based line and column within it, a place outside it, or none.
 */
export type EditPosition =
  | { readonly within: "user"; readonly line: number; readonly column: number }
  | { readonly within: "outside" }
  | { readonly within: "none" };

/**
 * A refusal: its class, the engine's or the package's sentence, the engine's code and hint where it has them, and
 * where it points.
 */
export interface EditRefusal {
  readonly refusal: EditRefusalClass;
  readonly sentence: string;
  readonly code?: string;
  readonly hint?: string;
  readonly at: EditPosition;
}

/** A text a part holds, with the language it is highlighted as, and the bound that cut it where one did. */
export interface EditText {
  readonly text: string;
  readonly language: string;
  readonly truncated?: { readonly limit: number; readonly reason: string };
}

/**
 * Plan an edit of the part `partId` of the object `path` names, of kind `kind`, from `text`, the reader's text for that
 * part, never assembled, split or escaped.
 */
export interface EditPlanRequest {
  readonly action: "plan";
  readonly path: readonly string[];
  readonly kind: string;
  readonly partId: string;
  readonly text: string;
}

/** Read the text the part `partId` of the object `path` names, of kind `kind`, holds now, as a plan's read would. */
export interface EditCurrentRequest {
  readonly action: "current";
  readonly path: readonly string[];
  readonly kind: string;
  readonly partId: string;
}

/**
 * Apply the plan the reader approved to the part `partId` of the object `path` names, of kind `kind`: its strategy,
 * unit, session pins, revision and consequences as Studio sealed them, and never the reader's text again. An
 * `unavailable` revision comes back with no reason (`EditApplyRevision`).
 */
export interface EditApplyRequest {
  readonly action: "apply";
  readonly path: readonly string[];
  readonly kind: string;
  readonly partId: string;
  readonly strategy: EditStrategy;
  readonly unit: EditUnit;
  readonly session: readonly EditSessionPin[];
  readonly revision: EditApplyRevision;
  readonly consequences: readonly EditConsequence[];
}

/** What `objects.edit` is asked to do: one request per action, each with its own members. */
export type EditRequest = EditPlanRequest | EditCurrentRequest | EditApplyRequest;

/**
 * What a `plan` request answers: what an apply would send, the session pins and revision it depends on, what it would
 * destroy, and the text the part holds as the plan read it, never cut; or why no plan was built. The plan's identity
 * (its id, time, address, engine and server) is Studio's, so a package answers none of it.
 */
export type EditPlanAnswer =
  | {
      readonly built: true;
      readonly strategy: EditStrategy;
      readonly unit: EditUnit;
      readonly session: readonly EditSessionPin[];
      readonly revision: EditRevision;
      readonly consequences: readonly EditConsequence[];
      readonly preimage: EditText;
    }
  | { readonly built: false; readonly refusal: EditRefusal };

/** What a `current` request answers: the text the part holds now, cut and marked where the package bounded its read. */
export interface EditCurrentAnswer {
  readonly current: EditText;
}

/**
 * What an `apply` request answers: what the apply did, as the engine answered it, one of seven outcomes. Studio
 * measures the apply's duration, so a package answers none.
 */
export type EditApplyAnswer =
  | { readonly outcome: "applied"; readonly revision: EditRevision }
  | {
      readonly outcome: "applied-with-collateral";
      readonly lost: readonly [EditConsequence, ...EditConsequence[]];
      readonly revision: EditRevision;
    }
  | { readonly outcome: "applied-elsewhere"; readonly undone: boolean; readonly wrote?: string }
  | { readonly outcome: "conflict"; readonly conflict: "object-changed"; readonly current: EditText }
  | {
      readonly outcome: "conflict";
      readonly conflict: "engine-refused-concurrent";
      readonly sentence: string;
      readonly code?: string;
    }
  | { readonly outcome: "refused"; readonly refusal: EditRefusal }
  | { readonly outcome: "interrupted"; readonly committed: "unknown" | "rolled-back"; readonly sentence: string };

/** What `objects.edit` answers, one form per action. */
export type EditAnswer = EditPlanAnswer | EditCurrentAnswer | EditApplyAnswer;

/** The form a request of action `A` answers: the one `checkEditAnswer` holds the answer to. */
export type EditAnswerOf<A extends EditAction> = {
  readonly plan: EditPlanAnswer;
  readonly current: EditCurrentAnswer;
  readonly apply: EditApplyAnswer;
}[A];

/**
 * State what a reader is about to take of the object `path` names, of kind `kind`: its stored bytes as they are now, or
 * those of the older version `version` names, the engine's own id of it. `version` is sent only for a kind that states
 * `hasContentVersions`; it is the caller's text, 1 to `CONTENT_TEXT_MAX.version` characters, which the package reads as
 * untrusted input.
 */
export interface ContentStatRequest {
  readonly action: "stat";
  readonly path: readonly string[];
  readonly kind: string;
  readonly version?: string;
}

/**
 * Read `length` bytes from `offset`, counted from 0, of the revision `revision` of the object `path` names, of kind
 * `kind`. `revision` and `size` are the ones a `stat` of the object answered, handed back unchanged; `offset` is below
 * `size`, so an object of size 0 is never read; `length` is 1 to `CONTENT_CHUNK_MAX_BYTES` and may reach past the
 * object's end. No version is repeated here, so the revision's text alone must lead back to its bytes.
 */
export interface ContentReadRequest {
  readonly action: "read";
  readonly path: readonly string[];
  readonly kind: string;
  readonly revision: string;
  readonly size: number;
  readonly offset: number;
  readonly length: number;
}

/** What `objects.content` is asked for: one request per action, each with its own members. */
export type ContentRequest = ContentStatRequest | ContentReadRequest;

/**
 * The bytes a `stat` request names: the revision's size in bytes, a non-negative safe integer; the package's own text
 * for the revision those bytes are, holding whatever the package needs to read exactly them again, an older version's id
 * included, since a `read` hands back nothing else; the name a file of them would take, never empty; and their media
 * type, or null where the engine states none. Each text is 1 to its `CONTENT_TEXT_MAX` characters, any characters, which
 * the host cleans.
 */
export interface ContentStated {
  readonly size: number;
  readonly revision: string;
  readonly fileName: string;
  readonly mediaType: string | null;
}

/**
 * What a `stat` answers where the object, or what the session's account may read of it, is the reason its bytes are not
 * handed over: the sentence that says why, held to what a source part's `unavailable` is, not blank and at most
 * `SOURCE_CHARACTER_LIMIT` characters. A lost connection, a timeout and a cancelled call are raised, never answered.
 */
export interface ContentUnavailable {
  readonly unavailable: string;
}

/** What a `stat` request answers: the bytes it names, or why the package does not hand them over. */
export type ContentStatAnswer = ContentStated | ContentUnavailable;

/**
 * One range: exactly the bytes asked for, as they are stored, cut only by the object's end, so
 * `min(length, size - offset)` of them. A `Uint8Array`, a subclass such as a Buffer or a view into a larger buffer
 * included. The package does not write to that memory after it answered; the host reads the answer into a plain copy of
 * its own and keeps no reference to the package's memory.
 */
export interface ContentRange {
  readonly bytes: Uint8Array;
}

/**
 * What a `read` answers where the request's revision is gone: the object was replaced or deleted, or the engine
 * discarded the revision. An object that has moved on is no reason for it alone: a revision that can still be read, such
 * as an older version's, stays readable after the object is overwritten. The host then breaks the file off, or starts
 * again at offset 0 from a new `stat`. A failure that says nothing of the revision, such as a lost connection or a
 * refused right, is raised.
 */
export interface ContentChanged {
  readonly changed: true;
}

/** What a `read` request answers: its range, or that the revision can no longer be read. */
export type ContentReadAnswer = ContentRange | ContentChanged;

/** What `objects.content` answers, two closed forms per action. Every other failure is raised. */
export type ContentAnswer = ContentStatAnswer | ContentReadAnswer;

/** The forms a request of action `A` answers: the ones `checkContentAnswer` holds the answer to. */
export type ContentAnswerOf<A extends ContentAction> = {
  readonly stat: ContentStatAnswer;
  readonly read: ContentReadAnswer;
}[A];

/**
 * What the target of an upload is taken to be, as a look answered it: nothing, or the revision that was there. The
 * package puts it into the write as a condition where the engine can check one, and looks again right before the write
 * where it cannot.
 */
export type UploadExpected = { readonly state: "absent" } | { readonly state: "revision"; readonly revision: string };

/** The object an upload is of: the one `path` names, of kind `kind`, which may not exist yet. */
interface UploadTarget {
  readonly path: readonly string[];
  readonly kind: string;
}

/** State what a file put under the object's name would replace, and whether the name can hold one. */
export interface UploadLookRequest extends UploadTarget {
  readonly action: "look";
}

/**
 * Put `bytes`, a whole file of at most `UPLOAD_PART_BYTES` bytes, none included, where the target is what `expected`
 * says. `mediaType` is the reader's own, 1 to `UPLOAD_TEXT_MAX.mediaType` characters the package reads as untrusted
 * input, or null where the file states none. The bytes are the host's own copy, which the package may read until it
 * answers and no longer, and neither writes to nor transfers away. They may be a view into a larger buffer: a package
 * that hands on `bytes.buffer` instead of `bytes` would store what is beside the file.
 */
export interface UploadWholeRequest extends UploadTarget {
  readonly action: "whole";
  readonly expected: UploadExpected;
  readonly mediaType: string | null;
  readonly bytes: Uint8Array;
}

/** Begin an upload in parts of a file of `size` bytes, over `UPLOAD_PART_BYTES` and at most the kind's `maxBytes`. */
export interface UploadBeginRequest extends UploadTarget {
  readonly action: "begin";
  readonly expected: UploadExpected;
  readonly mediaType: string | null;
  readonly size: number;
}

/**
 * Put part `number`, counted from 1, of the upload `upload` names, the text its begin answered. `size` is the size its
 * begin named, so the part holds exactly the bytes of the file that stand there: `UPLOAD_PART_BYTES`, or what is left of
 * the file for the last one (`uploadPartBytes`). The host may send a part again whose answer
 * it lost, and the last one sent under a number is the one that counts. The bytes are held as a whole's are.
 */
export interface UploadPartRequest extends UploadTarget {
  readonly action: "part";
  readonly upload: string;
  readonly size: number;
  readonly number: number;
  readonly bytes: Uint8Array;
}

/**
 * Make the object from the parts of `upload`, where the target is still what `expected` says. `size` is the size its
 * begin named, and `receipts` what each part answered, in the parts' order, one for each part of that size.
 *
 * What follows it: after `changed` the parts are still there, and the host sends the finish again with what a new look
 * answered, once the person agreed, or an abort. After a raised error it sends an abort. After `unconfirmed` it looks
 * first, and an abort of an upload that is gone answers `aborted`. It never sends a whole, a begin or a finish again by
 * itself: a repeat whose first try succeeded would answer `changed`, which reads as nothing written.
 */
export interface UploadFinishRequest extends UploadTarget {
  readonly action: "finish";
  readonly upload: string;
  readonly expected: UploadExpected;
  readonly size: number;
  readonly receipts: readonly string[];
}

/** Give up the upload `upload` names, and with it every part the engine holds of it. */
export interface UploadAbortRequest extends UploadTarget {
  readonly action: "abort";
  readonly upload: string;
}

/** What `objects.upload` is asked for: one request per action, each with its own members. */
export type UploadRequest =
  | UploadLookRequest
  | UploadWholeRequest
  | UploadBeginRequest
  | UploadPartRequest
  | UploadFinishRequest
  | UploadAbortRequest;

/**
 * The object that is there: its size in bytes, a non-negative safe integer; the package's own text for the revision it
 * is, 1 to `UPLOAD_TEXT_MAX.revision` characters, which `expected` hands back; and one sentence on what becomes of its
 * bytes when a file takes their place, not blank and at most `UPLOAD_TEXT_MAX.sentence` characters.
 */
export interface UploadThere {
  readonly size: number;
  readonly revision: string;
  readonly replaced: string;
}

/** What a look found under the object's name: an object, or null for nothing. */
export interface UploadLooked {
  readonly there: UploadThere | null;
}

/**
 * What a look answers where the object takes no file, such as one whose name the engine cannot store or one of a
 * connection whose own settings allow no write: the sentence that says why, held to what `UploadThere.replaced` is. A
 * lost connection, a timeout and a right the server refused are raised, never answered.
 */
export interface UploadRefused {
  readonly refused: string;
}

/**
 * The file is stored: its size in bytes, exactly the bytes the request put, and what the reader is told beside it, at
 * most `UPLOAD_NOTICES_MAX` sentences, each held to what `UploadThere.replaced` is.
 */
export interface UploadDone {
  readonly size: number;
  readonly notices: readonly string[];
}

/** What a write answers where the target is not what `expected` says, and nothing was written; nothing else is this. */
export interface UploadChanged {
  readonly changed: true;
}

/**
 * What a whole or a finish answers where the write was sent and its answer was lost or cannot be read, or where what is
 * stored is not the file: the object may or may not be stored. One sentence that says so and what to look at, held to
 * what `UploadThere.replaced` is. It is an answer and no error, since a raised error says the write was not carried out
 * and the host may show words of its own for one. A begin has no such form: a lost answer there is raised, and what it
 * may leave is an open upload.
 */
export interface UploadUnconfirmed {
  readonly unconfirmed: string;
}

/** What a begin answers: the package's own text for the upload, all it is handed again, 1 to `UPLOAD_TEXT_MAX.upload`. */
export interface UploadBegun {
  readonly upload: string;
}

/** What a part answers: the package's own text for the part it stored, 1 to `UPLOAD_TEXT_MAX.receipt` characters. */
export interface UploadPartAnswer {
  readonly receipt: string;
}

/** What an abort answers once the engine holds none of the upload's parts, also where the upload was gone already. */
export interface UploadAborted {
  readonly aborted: true;
}

/** The forms a request of action `A` answers: the ones `checkUploadAnswer` holds the answer to. */
export type UploadAnswerOf<A extends UploadAction> = {
  readonly look: UploadLooked | UploadRefused;
  readonly whole: UploadDone | UploadChanged | UploadUnconfirmed;
  readonly begin: UploadBegun | UploadChanged;
  readonly part: UploadPartAnswer;
  readonly finish: UploadDone | UploadChanged | UploadUnconfirmed;
  readonly abort: UploadAborted;
}[A];

/**
 * What `objects.upload` answers, the closed forms of each action. Every other failure is raised, and an error a
 * whole or a finish raises says that the write was not carried out: one whose outcome is not known answers `unconfirmed`.
 */
export type UploadAnswer = UploadAnswerOf<UploadAction>;

/**
 * The object facets. Each is implemented exactly when the manifest's `calls.objects` offers it. Written as methods so
 * an implementation over its own handle type is a `ProviderImpl<unknown>` too.
 */
export interface ObjectsImpl<Handle> {
  tree?(handle: Handle, request: TreeRequest, ctx: CallContext): Promise<TreeAnswer>;
  source?(handle: Handle, request: SourceRequest, ctx: CallContext): Promise<ObjectSourceDocument>;
  keyScan?(handle: Handle, request: KeyScanRequest, ctx: CallContext): Promise<KeyScanAnswer>;
  /**
   * The object edit: plan, read the part's current text, or apply, by the request's action. The package's own guard
   * (its revision's check) is what closes the window between a read and a write; Studio's compare of the current text
   * before an apply narrows it.
   */
  edit?(handle: Handle, request: EditRequest, ctx: CallContext): Promise<EditAnswer>;
  /**
   * An object's stored bytes: what they are now, or one range of the revision a stat answered, by the request's action.
   * The package reads every range from exactly that revision or answers `{ changed: true }`, which keeps a file from being
   * made of two versions.
   */
  content?(handle: Handle, request: ContentRequest, ctx: CallContext): Promise<ContentAnswer>;
  /**
   * A file put under an object's name, by the request's action. The package keeps nothing between two calls, so any
   * process may answer the next one, and refuses every write on a session opened with
   * `policy.readOnly` or with `policy.refuseWrites`, the connection's own read-only mode.
   */
  upload?(handle: Handle, request: UploadRequest, ctx: CallContext): Promise<UploadAnswer>;
}

/**
 * What `maintenance.run` is asked to run: one operation the session's engine lists, on the object or session `target`
 * names in the namespace `container` names. An absent `target` runs the operation over the whole database, and an
 * absent `container` names none.
 */
export interface MaintenanceRunRequest {
  readonly operation: MaintenanceOperation;
  /** The object a per-row control names, or the session id a `kill` ends. */
  readonly target?: string;
  /** The namespace the target lives in, by the engine's own meaning: a schema, a database, an owner, a bucket. */
  readonly container?: string;
}

/**
 * What `maintenance.run` answers: whether the engine took the operation, how long it ran in milliseconds and the
 * engine's sentence, and, for an operation whose answer is a table, its rows and their fields; `fields` is present
 * whenever `rows` is, and every row value is in the value codec's domain.
 */
export interface MaintenanceRunAnswer {
  readonly success: boolean;
  readonly executionTime: number;
  readonly message: string;
  readonly rows?: readonly Readonly<Record<string, unknown>>[];
  /** The order of the columns of `rows`. */
  readonly fields?: readonly string[];
}

/**
 * What `maintenance.preview` is asked to read: what one per-row operation would do to the object `path` addresses,
 * container levels first and the object last, so `path` is never empty.
 */
export interface MaintenancePreviewRequest {
  readonly operation: MaintenanceOperation;
  readonly path: readonly string[];
}

/** One figure a maintenance preview rests on, printed as a label and its value. */
export interface MaintenanceFact {
  readonly label: string;
  readonly value: string;
}

/**
 * What `maintenance.preview` answers: one sentence of what the operation will do, the facts it rests on, the
 * preflight's sentence where one refuses the operation, and how fresh or exact the facts are.
 */
export interface MaintenancePreview {
  readonly summary: string;
  readonly facts: readonly MaintenanceFact[];
  readonly refusal?: string;
  readonly note?: string;
}

/**
 * The maintenance facets. Each is implemented exactly when the manifest's `calls.maintenance` offers it. Written as
 * methods so an implementation over its own handle type is a `ProviderImpl<unknown>` too.
 */
export interface MaintenanceImpl<Handle> {
  run?(handle: Handle, request: MaintenanceRunRequest, ctx: CallContext): Promise<MaintenanceRunAnswer>;
  preview?(handle: Handle, request: MaintenancePreviewRequest, ctx: CallContext): Promise<MaintenancePreview>;
}

/** A monitoring panel, `$defs/monitoringPanels`' keys: the vocabulary an engine's `facets.monitoring` states. */
export type MonitoringPanel = keyof MonitoringPanels;

/** Read the overview panel. */
export interface MonitoringOverviewRequest {
  readonly panel: "overview";
}

/** Read the performance panel. */
export interface MonitoringPerformanceRequest {
  readonly panel: "performance";
}

/** Read the slow queries panel: at most `limit` queries, a bound the host resolves. */
export interface MonitoringSlowQueriesRequest {
  readonly panel: "slowQueries";
  readonly limit: number;
}

/** Read the active sessions panel: at most `limit` sessions, a bound the host resolves. */
export interface MonitoringActiveSessionsRequest {
  readonly panel: "activeSessions";
  readonly limit: number;
}

/** Read the table statistics panel: the tables of `schema`, or of every user schema when it is absent. */
export interface MonitoringTablesRequest {
  readonly panel: "tables";
  readonly schema?: string;
}

/** Read the index statistics panel: the indexes of `schema`, or of every user schema when it is absent. */
export interface MonitoringIndexesRequest {
  readonly panel: "indexes";
  readonly schema?: string;
}

/** Read the storage panel. */
export interface MonitoringStorageRequest {
  readonly panel: "storage";
}

/**
 * What `monitoring.panel` is asked to read: one request per panel, each told apart by its `panel` and with its own
 * members.
 */
export type MonitoringPanelRequest =
  | MonitoringOverviewRequest
  | MonitoringPerformanceRequest
  | MonitoringSlowQueriesRequest
  | MonitoringActiveSessionsRequest
  | MonitoringTablesRequest
  | MonitoringIndexesRequest
  | MonitoringStorageRequest;

/** What an overview metric's number counts: a plain count, a rate per second, bytes, a percentage, 0 to 100, or a time. */
export type OverviewMetricUnit = "count" | "per-second" | "bytes" | "percent" | "milliseconds";

/** Whether an overview metric needs a person: the package decides it, since only the engine knows its own limits. */
export type OverviewMetricStatus = "ok" | "warning" | "critical";

/**
 * One figure of an engine's own on its overview, for an engine whose state is not a database size and a table count: a
 * message broker's waiting messages, a cluster's unassigned shards. `id` is a short name that stays the same from one
 * read to the next, so a host can follow the figure over time, and `label` is what a person reads. `unit` is stated for
 * a number alone. A figure the engine did not publish is left out of the list, never answered as 0.
 */
export interface OverviewMetric {
  readonly id: string;
  readonly label: string;
  readonly value: number | string;
  readonly unit?: OverviewMetricUnit;
  readonly status?: OverviewMetricStatus;
  readonly detail?: string;
}

/**
 * The overview panel: the server's version and uptime, when it started, its open connections where the engine measures
 * them, its connection ceiling, where `0` says none is published, its size, in bytes where the engine publishes a byte
 * figure, and its table and index counts, the table count a floor where `tableCountSampledFrom` says what it counted.
 * `metrics` holds the engine's own figures, in the order they are shown; the other members stay required beside it,
 * and a host that draws the metrics may leave the size and the counts out.
 */
export interface DatabaseOverview {
  readonly version: string;
  readonly uptime: string;
  readonly startTime?: Date;
  readonly activeConnections?: number;
  readonly maxConnections: number;
  readonly databaseSize: string;
  readonly databaseSizeBytes?: number;
  readonly tableCount: number;
  readonly tableCountSampledFrom?: string;
  readonly indexCount: number;
  readonly metrics?: readonly OverviewMetric[];
}

/**
 * The performance panel, each figure present only where the engine measures it: the cache hit ratio as a percentage,
 * the engine's advice for a low one, transactions and queries per second, buffer pool usage as a percentage, deadlocks
 * and checkpoint write time.
 */
export interface PerformanceMetrics {
  readonly cacheHitRatio?: number;
  readonly cacheHitAdvice?: string;
  readonly transactionsPerSecond?: number;
  readonly queriesPerSecond?: number;
  readonly bufferPoolUsage?: number;
  readonly deadlocks?: number;
  readonly checkpointWriteTime?: string;
}

/** One slow query, with its statistics. */
export interface SlowQueryStats {
  readonly queryId?: string;
  readonly query: string;
  readonly calls: number;
  readonly totalTime: number;
  readonly avgTime: number;
  readonly minTime?: number;
  readonly maxTime?: number;
  readonly rows: number;
  readonly sharedBlksHit?: number;
  readonly sharedBlksRead?: number;
}

/** Which summary card a session counts toward; `waiting` is a session that is blocked. */
export type SessionActivity = "active" | "idle" | "idle-in-transaction" | "waiting" | "other";

/** One thing a statement's comment says, as its writer named it. */
export interface StatementTag {
  readonly key: string;
  readonly value: string;
}

/**
 * Who a statement says it comes from, read from a comment in the statement (`readStatementSender`), with a name, a part
 * or both. The statement says so itself: anybody who can send a statement can write any name.
 */
export interface StatementSender {
  /** The application or the agent. */
  readonly name?: string;
  /** The page, the job or the tool. */
  readonly part?: string;
  /**
   * What the comment says, in its order, what `name` and `part` were read from included. An empty value is left out, and
   * one longer than 128 characters is cut.
   */
  readonly tags: readonly StatementTag[];
}

/**
 * One session: its engine's own status word in `state`, the card it counts toward where the engine classifies its
 * vocabulary, who its statement says sent it, and `terminable` false on a row the engine's kill cannot end.
 */
export interface ActiveSessionDetails {
  readonly pid: number | string;
  readonly user: string;
  readonly database: string;
  readonly applicationName?: string;
  readonly clientAddr?: string;
  readonly state: string;
  readonly activity?: SessionActivity;
  readonly query: string;
  readonly sender?: StatementSender;
  readonly queryStart?: Date;
  readonly duration: string;
  readonly durationMs: number;
  readonly waitEventType?: string;
  readonly waitEvent?: string;
  readonly blocked?: boolean;
  readonly terminable?: boolean;
}

/** One table's statistics, each count and size present only where the engine publishes it. */
export interface TableStats {
  readonly schemaName: string;
  readonly tableName: string;
  readonly rowCount?: number;
  readonly liveRowCount?: number;
  readonly deadRowCount?: number;
  readonly tableSize?: string;
  readonly tableSizeBytes?: number;
  readonly indexSize?: string;
  readonly indexSizeBytes?: number;
  readonly totalSize: string;
  readonly totalSizeBytes: number;
  readonly lastVacuum?: Date;
  readonly lastAnalyze?: Date;
  readonly bloatRatio?: number;
}

/** One index's statistics. Its columns are a mutable list, as Studio's own type has them. */
export interface IndexStats {
  readonly schemaName: string;
  readonly tableName: string;
  readonly indexName: string;
  readonly indexType?: string;
  readonly columns: string[];
  readonly isUnique: boolean;
  readonly isPrimary: boolean;
  readonly indexSize: string;
  readonly indexSizeBytes?: number;
  readonly scans: number;
  readonly usageRatio?: number;
}

/** One storage area: its name, where it lives, its size and usage, and its write-ahead log's size where it has one. */
export interface StorageStats {
  readonly name: string;
  readonly location?: string;
  readonly size: string;
  readonly sizeBytes: number;
  readonly usagePercent?: number;
  readonly walSize?: string;
  readonly walSizeBytes?: number;
}

/**
 * What `monitoring.panel` answers: one form per panel with exactly one key, the panel's own, holding what that panel
 * reads, which is the monitoring payload's member for that panel.
 */
export type MonitoringPanelAnswer =
  | { readonly overview: DatabaseOverview }
  | { readonly performance: PerformanceMetrics }
  | { readonly slowQueries: readonly SlowQueryStats[] }
  | { readonly activeSessions: readonly ActiveSessionDetails[] }
  | { readonly tables: readonly TableStats[] }
  | { readonly indexes: readonly IndexStats[] }
  | { readonly storage: readonly StorageStats[] };

/**
 * The counts of the session's own pool: its connections in all, the idle and the active ones, the requests waiting for
 * one, and the configured ceiling where the provider reports one.
 */
export interface PoolStats {
  readonly total: number;
  readonly idle: number;
  readonly active: number;
  readonly waiting: number;
  readonly max?: number;
}

/**
 * The monitoring facets. Each is implemented exactly when the manifest's `calls.monitoring` offers it. Written as
 * methods so an implementation over its own handle type is a `ProviderImpl<unknown>` too.
 */
export interface MonitoringImpl<Handle> {
  panel?(handle: Handle, request: MonitoringPanelRequest, ctx: CallContext): Promise<MonitoringPanelAnswer>;
  poolStats?(handle: Handle, ctx: CallContext): Promise<PoolStats>;
}

/** One of the slowest queries a health answer names. */
export interface SlowQuery {
  readonly query: string;
  readonly calls: number;
  readonly avgTime: string;
}

/** One session a health answer names. */
export interface ActiveSession {
  readonly pid: number | string;
  readonly user: string;
  readonly database: string;
  readonly state: string;
  readonly query: string;
  readonly duration: string;
}

/**
 * What `health` answers: the count of open connections where the engine measures it, left out where it cannot and never
 * a zero in its place, the database's size, its cache hit ratio, its slowest queries and its sessions. Beside them, where
 * the server reports them about itself, its uptime and description as it renders them and the health read's own round
 * trip in milliseconds, each left out where the package does not read it.
 */
export interface HealthInfo {
  readonly activeConnections?: number;
  readonly databaseSize: string;
  readonly cacheHitRatio: string;
  readonly slowQueries: readonly SlowQuery[];
  readonly activeSessions: readonly ActiveSession[];
  readonly uptime?: string;
  readonly description?: string;
  readonly roundTripMs?: number;
}

/**
 * One caution a Test Connection check answers: `text`, the caution in the package's own words, and `id`, where the
 * package names the caution, a stable name in a declared caution id's form, which Studio logs and never shows.
 */
export interface CheckCaution {
  readonly text: string;
  readonly id?: string;
}

/** What a Test Connection check answers: the cautions it found, in the order Studio shows them, none where it found none. */
export interface TestConnectionCheckAnswer {
  readonly cautions: readonly CheckCaution[];
}

/**
 * The Test Connection facets. Each is implemented exactly when the manifest's `calls.testConnection` offers it. Written
 * as methods so an implementation over its own handle type is a `ProviderImpl<unknown>` too.
 */
export interface TestConnectionImpl<Handle> {
  /**
   * The cautions a user's Test Connection shows beside a successful open.
   *
   * Studio calls it only for a user's Test Connection (the connection dialog's Test and Save, and a library host's
   * `testConnectionWarnings`), once per test, on the handle the test's `open` answered, after that open and before its
   * `health`; never on any other path, so a check may send what no other call should. It answers cautions, never an
   * error: a throw, an answer past `ctx.deadline` and an answer outside the form are the package's defect, which Studio
   * logs and shows as its own caution that a check did not finish, with no text of the package's.
   *
   * `ctx.deadline` is at most `TEST_CONNECTION_CHECK_BUDGET_MS` ahead, and `ctx.signal` aborts at it: a check bounds its
   * own probes inside it and answers what it found, naming in a caution what it did not reach, and stops when the
   * signal aborts, since Studio then reads the session's health and closes it.
   *
   * A check sends only to the endpoints its open reached, under the session's TLS and through `ctx.socketEgress`, with
   * what its open kept in the handle, and changes nothing a user could observe once it returns: a server session it
   * creates it releases, and it may send a request the open did not, such as one without the credential, to learn what
   * the server allows.
   *
   * Each caution is the package's own sentence, never a caught error's or a library's text, at most
   * `CHECK_CAUTION_TEXT_MAX` UTF-16 code units, with no control character, line or paragraph separator, bidi control or
   * direction mark, so a name of the server's objects it carries is written escaped; at most `CHECK_CAUTIONS_MAX` of
   * them. Its words depend only on what the server reports, in a fixed order, since the dialog's second Save stops again
   * on a caution that changed. Where the engine's record grants the package its own words, Studio shows each text
   * through core's scrub; where it does not, Studio shows one sentence naming their count and logs each.
   */
  check?(handle: Handle, ctx: CallContext): Promise<TestConnectionCheckAnswer>;
}

/**
 * What `agent.reading` is asked to read: the curated reading `reading` names by its id, one an engine's statement
 * language states (`statementLanguageData.agent.readings`), with `input`, the values the model wrote for its fields by
 * the field's name, each one of the kind and within the bound its field states and every required field present
 * (`checkAgentReadingRequest` holds the host to it); `maxRows`, the most rows the answer may carry, from 1 to the
 * reading's `rowCeiling`; and `maxBytes`, the most bytes of rows the run may carry, a positive whole number.
 */
export interface AgentReadingRequest {
  readonly reading: string;
  readonly input: Readonly<Record<string, string>>;
  readonly maxRows: number;
  readonly maxBytes: number;
}

/**
 * What `agent.reading` answers, one of three closed forms, told apart by `kind`: `rows`, the reading's columns and its
 * rows, each row an array of one cell for each column, in the value codec's domain, and at most the request's `maxRows`
 * of them; `refused`, with `code`, one of the codes the reading's `refusals` state, where the engine's fact keeps it
 * from answering; `over-ceiling`, where the reading holds more rows than the request's `maxRows`, which the package may
 * answer instead of reading them all. `checkAgentReadingAnswer` reads it.
 */
export type AgentReadingAnswer =
  | {
      readonly kind: "rows";
      readonly columns: readonly Column[];
      readonly rows: readonly (readonly unknown[])[];
    }
  | { readonly kind: "refused"; readonly code: string }
  | { readonly kind: "over-ceiling" };

/**
 * An agent reading's answer as the host's check read it (`checkAgentReadingAnswer`): `rows` and `over-ceiling` as
 * `AgentReadingAnswer` states them, and a declared refusal with `refusal`, the row the reading states for its code, so
 * the host reads the refusal's words without looking the code up again.
 */
export type DeclaredAgentReadingAnswer =
  | Extract<AgentReadingAnswer, { kind: "rows" }>
  | { readonly kind: "refused"; readonly code: string; readonly refusal: AgentReadingRefusal }
  | Extract<AgentReadingAnswer, { kind: "over-ceiling" }>;

/**
 * The agent facets. Each is implemented exactly when the manifest's `calls.agent` offers it. Written as methods so an
 * implementation over its own handle type is a `ProviderImpl<unknown>` too.
 */
export interface AgentImpl<Handle> {
  /**
   * Answers one curated reading an engine's statement language states, on the handle of the engine's read-only
   * statement session, the session opened with `readOnly` and `sendsStatements` in its policy: the input is the
   * model's and reaches the engine, so the reading is a data read under the engine's read boundary.
   *
   * Studio checks the request before the call (`checkAgentReadingRequest`), so a package is never handed a reading its
   * engine does not state or an input outside the reading's fields, and reads the answer after it
   * (`checkAgentReadingAnswer`), so an answer outside its closed forms is refused as the package's defect and never
   * read. A reading answers `over-ceiling` rather than cutting its rows, and `refused` with one of its declared codes
   * for the engine's fact, never for a failure of the read, which it raises as an error.
   */
  reading?(handle: Handle, request: AgentReadingRequest, ctx: CallContext): Promise<AgentReadingAnswer>;
}

/** A package's implementation: the functions the host calls, keyed by the path of each call's name. */
export interface ProviderImpl<Handle> {
  open(ctx: OpenContext): Promise<OpenAnswer<Handle>>;
  close(handle: Handle, ctx: CallContext): Promise<void>;
  /** Reaches the engine and answers its health; every session answers it. */
  health(handle: Handle, ctx: CallContext): Promise<HealthInfo>;
  readonly console: ConsoleImpl<Handle>;
  /** The object facets; may be absent, or an empty record, when the implementation offers none. */
  readonly objects?: ObjectsImpl<Handle>;
  /** The maintenance facets; may be absent, or an empty record, when the implementation offers none. */
  readonly maintenance?: MaintenanceImpl<Handle>;
  /** The monitoring facets; may be absent, or an empty record, when the implementation offers none. */
  readonly monitoring?: MonitoringImpl<Handle>;
  /** The Test Connection facets; may be absent, or an empty record, when the implementation offers none. */
  readonly testConnection?: TestConnectionImpl<Handle>;
  /** The agent facets; may be absent, or an empty record, when the implementation offers none. */
  readonly agent?: AgentImpl<Handle>;
}

/**
 * The record a package's entry default-exports: a plain object, with no class and no brand, because several copies
 * of the SDK may share Studio's process and a brand of one copy means nothing to another.
 */
export interface ProviderModule {
  readonly contract: typeof PROVIDER_CONTRACT;
  /** A deep-frozen copy of the manifest the package passed; the schema admits it at the loader, not here. */
  readonly manifest: unknown;
  readonly impl: ProviderImpl<unknown>;
  /**
   * The package's function table, by engine id and then by name, present exactly where the package exports functions
   * its manifest names at the table's slots (`FUNCTION_TABLE_SLOTS`).
   */
  readonly functions?: ProviderFunctions;
}
