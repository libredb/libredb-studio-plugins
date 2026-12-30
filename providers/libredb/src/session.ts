/**
 * LibreDB's session: a local `.libredb` file opened in-process through the `@libredb/libredb` driver the package
 * bundles. LibreDB has no server or wire protocol; the file is the one Studio admitted for the connection
 * (`ctx.admittedFile`, read from `database`). The on-disk format is raw ordered key-value bytes, so this session
 * presents keys grouped by their `:`-prefix as pseudo-"tables" (the Redis pattern) and answers a small
 * get/put/delete/prefix/range command grammar over the kv lens.
 *
 * Since `@libredb/libredb` 0.0.2 the file also carries a persisted CATALOG: the lenses record, under a reserved key
 * prefix, which lens (`document` / `relational`) each namespace belongs to and, for a relational table, its column
 * schema. The object tree reads `catalog(db)` to present faithful per-kind views (real columns for relational tables,
 * a document view for collections) while uncataloged namespaces fall back to the raw key-prefix grouping. The reserved
 * catalog keys are themselves internal metadata and are excluded from every user-facing view.
 *
 * The driver's API is synchronous; the record's calls wrap it to answer the async contract (./provider.ts).
 *
 * This module is Studio's legacy LibreDB provider (src/lib/db/providers/embedded/libredb.ts) moved into the package:
 * no base class, the capabilities and labels it answered in code now the manifest's object model, presentation and
 * statement language data, and its method names, sentences and comments kept. Which handle a session reads through is
 * the registry's (./handles.ts) for the editor and the operations profile, and the session's own read-only handle for
 * the agent's statements.
 */
import {
  type CatalogEntry,
  type CatalogRegistry,
  catalog,
  type Database,
  isReservedKey,
  type Kv,
  kv as kvLens,
  LibreDbError,
  open,
  version,
} from "@libredb/libredb";
import type {
  ColumnSchema,
  Container,
  DatabaseObject,
  DatabaseOverview,
  HealthInfo,
  IndexSchema,
  IndexStats,
  KindCount,
  ObjectDetail,
  ObjectDetailBatch,
  OpenContext,
  PageBound,
  RowBatch,
  StorageStats,
  TableStats,
} from "@libredb/provider-sdk/calls";
import { BATCH_MAX_BYTES, PAGE_MAX_BYTES } from "@libredb/provider-sdk/calls";
import { composeObjectModel } from "@libredb/provider-sdk/compose";
import type { ComposedObjectKind, ObjectModel } from "@libredb/provider-sdk/manifest";
import { comparePaths } from "@libredb/provider-sdk/objects";
import { carriesLossyNumber, formatBytes } from "@libredb/provider-sdk/values";
import * as fs from "node:fs";
import * as path from "node:path";
import manifest from "../libredb-provider.json" with { type: "json" };
import {
  firstLibreDBCommandLine,
  LIBREDB_UNMATCHED_QUOTE,
  type LibreDBReadCommand,
  readLibreDBReadCommand,
  tokenizeLibreDBCommand,
} from "./command";
import {
  kernelFailure,
  LibreDBBudgetRefusal,
  LibreDBConfigError,
  LibreDBConnectionError,
  LibreDBError,
  LibreDBQueryError,
  LibreDBRefusedBeforeSend,
} from "./errors";
import { assertRegularFilesOrMissing, linkedFileOf } from "./files";
import { acquireOperations, acquireWriter, type HeldLibreDBHandle, LIBREDB_LOCKED, release } from "./handles";
import { withinMemory } from "./memory";
import { completed, type NullableColumns, nullableColumns, typeText } from "./nullable";
import { LibreDBNotAStoreError, libredbReadOnlyFileSystem } from "./read-only-file";
import { behind, entriesOf, type KeyRange, rangeOf, sizeOf, textOf } from "./scan";
import { deleteKey, writeKey } from "./write";

/** SQLite's in-memory database name, which LibreDB does not have (#1450). */
const LIBREDB_MEMORY_NAME = ":memory:";

/** What a file that is not a LibreDB store is refused with, by the kernel's format check or the read-only adapter. */
const LIBREDB_NOT_A_DATABASE = "The file is not a LibreDB database. It was left untouched \u2014 check the path.";

/** The file the kernel keeps beside a database: its writer lock. */
const LIBREDB_SIDECAR_SUFFIXES = [".lock"] as const;

/** The refusal of an open handed no admitted file. */
const LIBREDB_NO_ADMITTED_FILE =
  "This connection's file was not admitted by Studio: a LibreDB session opens only the file the host admitted for it";

/**
 * The opening of each read budget's refusal: Studio's shared sentences (src/lib/db/read-only-budget.ts) copied, since a
 * package imports nothing of Studio, as the SQLite package copied them (packages/provider-sqlite/src/provider.ts).
 */
const ROW_BUDGET_PREFIX = "Read-only execution exceeded the row budget";
const BYTE_BUDGET_PREFIX = "Read-only execution exceeded the byte budget";
const TIME_BUDGET_PREFIX = "Read-only execution exceeded the time budget";

/**
 * The ceiling of a statement timeout, and the budget check that names it: a copy of Studio's `assertReadOnlyBudget`
 * (src/lib/db/read-only-budget.ts at 1689df5c3), which the legacy provider ran on every agent read, as the Cassandra,
 * MongoDB and SQL Server packages hold theirs. The SDK hands the budget over as the host wrote it, so a field the read
 * cannot honour is refused whole, fail-closed, in the legacy sentence and with the legacy field names.
 */
const MAX_STATEMENT_TIMEOUT_MS = 2_147_483_647;

function assertReadOnlyBudget(budget: LibreDBReadBudget): void {
  const fields: Array<[name: string, value: unknown, max: number]> = [
    ["statementTimeoutMs", budget.timeoutMs, MAX_STATEMENT_TIMEOUT_MS],
    ["maxResultRows", budget.maxRows, Number.MAX_SAFE_INTEGER],
    ["maxResultBytes", budget.maxBytes, Number.MAX_SAFE_INTEGER],
  ];
  for (const [name, value, max] of fields) {
    if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > max) {
      throw new LibreDBQueryError(`Read-only execution budget field ${name} must be a positive integer <= ${max}`);
    }
  }
}

/** Studio's cache hit ratio placeholder for an engine that measures none (src/lib/monitoring-cache-ratio.ts), copied. */
const CACHE_HIT_RATIO_UNAVAILABLE = "N/A";

function isDirectory(dir: string): boolean {
  try {
    return fs.statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

/**
 * The kernel opens its `.lock` sidecar first, so a missing directory surfaced as an ENOENT about a `.lock` file the user
 * never named (#1450). Said in the user's terms instead; the directory is not created, because a connection setting
 * should not make directories.
 */
function assertDirectoryOf(file: string): void {
  const directory = path.dirname(file);
  if (isDirectory(directory)) return;
  throw new LibreDBConnectionError(
    `The directory ${directory} does not exist. Create it, or choose a file in an existing directory.`,
  );
}

/**
 * The file's identity, size and modification time: a commit appends to the write-ahead log, so any commit changes it.
 * What a read-only handle compares to tell whether its snapshot is still the file's committed state.
 */
function fileSnapshotOf(file: string): string {
  const stat = fs.statSync(file);
  return `${stat.ino}:${stat.size}:${stat.mtimeMs}`;
}

/** The file opened through the read-only adapter: no lock, and no call on the handle can change the file. */
function openReadOnly(file: string): Database {
  return open({ path: file, fs: withinMemory(libredbReadOnlyFileSystem()) });
}

/** The refusal of an offset on a command that answers one row. */
const OFFSET_WITHOUT_PAGES = "Only prefix and range answer in pages. Run this command without an offset.";

/** The most characters of a key that a refusal names. */
const NAMED_KEY_CHARS = 200;

/** `key` as a refusal names it: cut where it is long, and never between the two halves of a surrogate pair. */
function namedKey(key: string): string {
  if (key.length <= NAMED_KEY_CHARS) return key;
  const last = key.charCodeAt(NAMED_KEY_CHARS - 1);
  return `${key.slice(0, last >= 0xd800 && last <= 0xdbff ? NAMED_KEY_CHARS - 1 : NAMED_KEY_CHARS)}...`;
}

/** Refuses a value of `size` bytes that no page of Studio has room for, before a text is made of it. */
function refuseTooLarge(key: string, size: number): void {
  if (size <= PAGE_MAX_BYTES) return;
  throw new LibreDBQueryError(
    `The value of ${namedKey(key)} is ${formatBytes(size)}, more than the ${formatBytes(PAGE_MAX_BYTES)} that one page of Studio has room for. A range that ends at this key, or starts behind it, shows the others.`,
  );
}

/** One row's share of the byte budget: its JSON size, Studio's shared measure (`measureRowBytes`), copied. */
function measureRowBytes(row: unknown): number {
  return Buffer.byteLength(JSON.stringify(row));
}

// ============================================================================
// The panel this engine cannot answer, and the one cap that can stop another
// ============================================================================

/**
 * The ceiling on the keys of the one keyspace scan every namespace figure is derived from.
 *
 * The kernel keeps no per-namespace counter, so "how many rows" here means "how many keys a scan reached", and the
 * scan is bounded so a large file cannot hang a schema refresh. Exported because it is also the number
 * `tableStatsTruncated` names to the user.
 */
export const LIBREDB_MAX_KEY_SCAN = 10000;

/**
 * The ceiling on the names that scan keeps, in characters. A key without a colon is a group of its own, so a store of
 * long ones is all names: 1,500 keys of 100 KB ended a container of 512 MiB after a few looks at the tree.
 */
const LIBREDB_MAX_NAME_SCAN = 4 * 2 ** 20;

/** Where the scan stopped before the last key: after how many keys, and at which of its two ceilings. */
interface ScanStop {
  readonly keys: number;
  readonly limit: string;
}

/**
 * Sessions: refused on every database, because the concept has no source here.
 *
 * `@libredb/libredb` 0.4.0 publishes no session, connection or client call at all (grepped over its shipped `.d.ts`),
 * and the file is opened in this server's own process. The `<path>.lock` it holds is not a session registry either:
 * measured, it says which process holds it (`libredb-lock`, then the pid, the host, a nonce, and on Linux when the
 * process started and in which container) - the process is THIS server's, and there is no user or statement in it to
 * build a session row from. `[]` said the store was asked who was connected and answered nobody, which is the opposite
 * of the truth: nobody can be asked.
 */
export const LIBREDB_ACTIVE_SESSIONS_REFUSAL =
  "LibreDB is embedded: the file is opened inside this server's own process, and its API has no session, connection or client call to ask (@libredb/libredb 0.4.0). The exclusive lock it takes admits one process and names only that process, this server's own, with no user or statement to build a session row from, so there is nothing to list here rather than a list that came back empty.";

/**
 * Tables: refused only when the scan was cut off, never otherwise.
 *
 * Below both ceilings the key count IS the row count and the panel answers it. Above one of them every namespace's figure is
 * short by an unknown amount, and a silently low row count is the same class of fabrication as the empty panel this
 * work removed.
 */
const tableStatsTruncated = ({ limit }: ScanStop): string =>
  `LibreDB keeps no row counter, so this panel counts each namespace's keys - and that scan stops at ${limit}, which this database exceeds. Every count would be short by an unknown amount, so none is reported. The namespaces themselves are in the schema tree.`;

// ============================================================================
// Object model (issue #789)
// ============================================================================

/**
 * The three kinds this store holds, as the manifest's object model states them (`table`, `collection`, `keyspace`),
 * and the measurement that produced the list.
 *
 * Nothing external describes this engine's object surface, so the list is a MEASUREMENT of `@libredb/libredb` 0.4.0
 * rather than a reading of anyone's documentation. Two things were enumerated: the package's entire export surface, and
 * a database opened cold after being written through every lens it publishes.
 *
 * The whole export surface is twelve names - `open`, `kv`, `doc`, `table`, `catalog`, `isReservedKey`,
 * `CATALOG_PREFIX`, `RESERVED_MARKER`, `nodeFileSystem`, `readonlyFileSystem`, `version`, `LibreDbError` - and a
 * `Database` handle publishes exactly `close`, `compact` and `transact`. There is no view, no routine, no procedure, no
 * trigger, no sequence and no constraint object anywhere in it. An index is there since 0.4.0, but as a part of the
 * table or the collection it is on, which `describeObject` answers, and not as an object with a name of its own. So none
 * of those is declared: a kind an engine cannot have is a folder whose zero badge reads as a measurement (standing
 * ruling 4).
 *
 * What it DOES hold is a persisted catalog, and that is why the answer is not the single kind Redis has. Read cold, the
 * catalog is a registry of NAMED namespaces: a `table()` records `{ kind: "relational", schema }` and a `doc()` records
 * `{ kind: "document" }` on its first write, both under the reserved key prefix, and both are addressed by the name the
 * person who created them chose. Those two are objects somebody named. The third kind is not: `keyspace` is the prefix
 * grouping this server derives by collapsing a bounded scan of raw keys, which is what `tablesAreDerivedGroupings`
 * says and what the refusal below carries.
 *
 * `CatalogEntry.kind` publishes a THIRD arm, `"kv"`, which no write in the package ever records (measured: raw `kv`
 * writes leave the catalog untouched, and the two lens constructors are the only writers). It is not given a kind of
 * its own, and the mapping in `objectKindFor` is TOTAL rather than a match over the two arms that exist: a catalog
 * entry this declaration does not model keeps its keys in the derived `keyspace` grouping, where they are still counted
 * and still listed, instead of falling out of both the count and the listing (standing ruling 5a). Totality of the
 * MAPPING is only half of it: `scanGroups` injects every cataloged namespace the key scan never reached through the
 * same mapping, with no arm filtered out ahead of it, so an unmodelled entry holding ZERO keys is counted and listed too
 * rather than being the one shape that disappears.
 *
 * No kind declares `acceptsRowWrites`: the query grammar is `get` / `put` / `delete` / `prefix` / `range` and has no
 * INSERT, so Generate Test Data would have nothing to emit. No kind states a source language either, and the reason is
 * per kind (#789). A document entry records `{ kind: "document" }` and nothing more, and a `keyspace` is a prefix this
 * server derived, so neither has anything authored to show. A relational table's entry DOES persist its
 * `{ primaryKey, columns }` schema, and it stays out anyway: that map is already what `describeObject` answers as the
 * table's columns, no statement in this grammar could re-apply an edited one, and `recordRelational` throws on a schema
 * mismatch rather than migrating.
 *
 * EVERY kind declares `hasColumns`, measured rather than assumed: `columnsForGroup` below has exactly three arms, one
 * per kind, and none of them can answer an empty list - a cataloged table answers its declared column map, a cataloged
 * collection answers the id/document pair, and a derived grouping answers the key/value pair.
 */
const LIBREDB_OBJECT_KINDS: readonly ComposedObjectKind[] = composeObjectModel(
  manifest.engines[0].objects as ObjectModel,
).objectKinds;

/**
 * Which declared kind a scanned namespace belongs to, from the CATALOG and nothing else.
 *
 * Total on purpose, and the default arm is load-bearing rather than defensive. The package's `CatalogEntry.kind` is a
 * union of three and only two of them are ever written today, so a match over exactly those two would silently drop a
 * namespace out of the tree the day a third appears - the shape standing ruling 5a names as the worst defect in this
 * epic, because the count and the listing lose it together and every conformance check still passes. Anything
 * unmodelled lands on the derived grouping, which is where its raw keys are visible anyway.
 *
 * Nothing here reads the NAME to decide what it is holding: a cataloged collection and a bare key may legitimately be
 * called the same thing, and the fixture holds exactly that pair.
 */
function objectKindFor(entry: CatalogEntry | undefined): string {
  if (entry?.kind === "relational") return "table";
  if (entry?.kind === "document") return "collection";
  return "keyspace";
}

/**
 * The one kind whose members are DERIVED from the bounded key walk rather than named by the catalog, taken from the
 * function above rather than written out again, so the two cannot come apart if the derived arm ever changes.
 *
 * This engine holds BOTH shapes at once, which is why the fourth `KindCount` state is per KIND and not a per-provider
 * flag: `table` and `collection` are enumerated from `catalog(db)`, read whole as an eager snapshot, so those counts
 * are populations however far the key scan got; this one is a count of what the scan SAW (#789).
 */
const SCAN_DERIVED_KIND_ID = objectKindFor(undefined);

/**
 * What a `keyspace` count was counted FROM once the walk has stopped at one of its ceilings, phrased to follow "counted
 * from", which is how Studio's tree builds the badge's title.
 *
 * Only then: below them the walk reached every key in the file, so the grouping count is a population and marking
 * it a floor would teach a reader to discount an exact number. That is the same line `getTableStats` draws with
 * `tableStatsTruncated`, and both read the same `stopped` from the same pass.
 */
const keyScanSample = ({ keys }: ScanStop): string =>
  `the first ${keys.toLocaleString("en-US")} keys of a bounded key scan`;

/**
 * The SECOND of the two sentences `describeObjects` reports a bound with, and they are two DIFFERENT bounds rather than
 * two phrasings of one (#789).
 *
 * The first is the CALLER's (`callerBoundTruncationReason`), the sentence every provider shares so that one event reads
 * one way whichever engine is open. This one is a bound the caller never asked for and this session did not choose per
 * call: the key walk stops at `LIBREDB_MAX_KEY_SCAN` keys or `LIBREDB_MAX_NAME_SCAN` characters of names, so on a
 * larger file the derived groupings are the groupings of a SAMPLE. A cap nobody can see is exactly what
 * `ObjectDetailBatch.truncated` exists to prevent, so this one is reported on an UNBOUNDED call too, and both are
 * named when both bite.
 *
 * It reuses `keyScanSample`, the same words `countObjects` puts on the badge through
 * `KindCount.sampledFrom`, so a person meeting the fact twice meets it in one wording.
 */
const scanBoundReason = (stop: ScanStop): string => `the key walk stopped at ${keyScanSample(stop)}`;

/** The truncation sentence of a bulk column read the caller bounded: Studio's shared sentence (object-kinds.ts), copied. */
function callerBoundTruncationReason(limit: number): string {
  return `the bulk column read was bounded at ${limit} object${limit === 1 ? "" : "s"} by its caller`;
}

/**
 * Refuses a container path that is not the shape the object model describes.
 *
 * On LibreDB the only valid container path is the empty one: a database is ONE FILE holding one flat namespace, with
 * no catalog and no schema above it, so every object is addressed at the root container (`containerLevels: []`,
 * `containerPathShapes: "exact"`). Studio's host refuses another shape before the call; this check holds the same line
 * for a caller that reaches the record directly, in the words Studio's shared check wrote for the legacy provider.
 *
 * It raises rather than answering an empty folder, because a path of another shape came from a caller holding another
 * engine's model, and an empty folder looks exactly like a database holding nothing.
 */
function assertContainerPath(container: readonly string[]): void {
  if (container.length === 0) return;
  throw new LibreDBQueryError(`A LibreDB container path is empty, received ${JSON.stringify(container)}`);
}

/** The secondary indexes of a table or a collection, each on one field and named by it. */
function indexesOf(entry: CatalogEntry | undefined): IndexSchema[] {
  return (entry?.indexes ?? []).map(({ field, unique }) => ({ name: field, columns: [field], unique }));
}

/** One enumerated object, with the two things `describeObject` needs to describe it. */
interface LibreDBEnumeratedObject {
  readonly object: DatabaseObject;
  /** The catalog entry that named it. Absent for a derived grouping. */
  readonly entry: CatalogEntry | undefined;
  /** The scanned key-prefix group it owns: `employees:*` for the table `employees`. */
  readonly groupName: string;
  /** The keys the bounded walk saw under it. Carried so `describeObject` can rebuild the SAME columns every other
   * surface answers, rather than a second shape with a 0 in it. */
  readonly rowCount: number;
}

/** What a command answers before its execution time is added: its columns, its rows by position, and its row count. */
export interface LibreDBRows {
  readonly fields: readonly string[];
  readonly values: readonly (readonly unknown[])[];
  readonly rowCount: number;
  /** Set where `values` are the first rows and not all of them: answers every row, a part at a time, `values` first. */
  readonly read?: () => RowBatch;
  /** Whether the rows are those of the page that was asked for. Absent where a command knows no pages. */
  readonly pageApplied?: boolean;
}

/** The read budget of an agent statement: its rows and bytes, and the milliseconds the call was handed. */
export interface LibreDBReadBudget {
  readonly maxRows: number;
  readonly maxBytes: number;
  readonly timeoutMs: number;
}

// ============================================================================
// LibreDB session
// ============================================================================

export class LibreDBSession {
  private db: Database | null;
  private kv: Kv | null;
  private readonly dbVersion = version;
  /** The snapshot the agent statement session's held handle was opened on: see `ensureConnected`. */
  private snapshotOf: string | null;

  private constructor(
    /** The admitted absolute file path. */
    readonly dbPath: string,
    /**
     * Whether this session was opened for an acquisition that sends statements under the agent read-only profile. Then
     * the file is opened through the read-only file adapter (./read-only-file.ts): no writer lock is taken, so it opens
     * beside the editor's writer, and no call on it can change the file. Only then does `queryReadOnly` answer.
     */
    private readonly readOnlyProfile: boolean,
    /** The registry's handle the editor and the operations profile read through; null for the agent's statements. */
    private held: HeldLibreDBHandle | null,
    db: Database,
    snapshotOf: string | null,
  ) {
    this.db = db;
    this.kv = kvLens(db);
    this.snapshotOf = snapshotOf;
  }

  // --------------------------------------------------------------------------
  // Validation & lifecycle
  // --------------------------------------------------------------------------

  /**
   * Open the file Studio admitted for `ctx`, under the policy's profile: the agent's statement session on a read-only
   * handle of its own, the operations profile and the editor on the registry's shared handle (./handles.ts).
   *
   * The connection's `database` is read only to refuse what the legacy provider refused before any open: no path at
   * all, and SQLite's in-memory name. Every filesystem use reads the admitted file, an absolute path Studio resolved
   * against its working directory with a NUL byte and its own storage files refused there, so nothing resolves the
   * configured path again. An open handed no admitted file is refused by name.
   */
  static open(ctx: OpenContext): LibreDBSession {
    const database = ctx.connection.database;
    if (typeof database !== "string" || database === "") {
      throw new LibreDBConfigError('LibreDB requires a file path (use the "database" field, e.g. /data/app.libredb)');
    }
    // SQLite's in-memory name means nothing to LibreDB: `path.resolve()` turned it into a file literally named
    // `:memory:` in the server's working directory, and Test Connection answered "Connected successfully" for a store
    // nobody asked for (#1450).
    if (database.trim() === LIBREDB_MEMORY_NAME) {
      throw new LibreDBConfigError(
        `LibreDB has no in-memory mode: "${LIBREDB_MEMORY_NAME}" would create a file of that name. Give the path of a .libredb file, e.g. /data/app.libredb`,
      );
    }
    const dbPath = ctx.admittedFile;
    if (dbPath === undefined) throw new LibreDBConfigError(LIBREDB_NO_ADMITTED_FILE);
    assertDirectoryOf(dbPath);
    const readOnlyProfile = ctx.policy.readOnly && ctx.policy.sendsStatements;
    try {
      // Before the kernel opens anything: it opened a FIFO and reported a connection to it. Its `.lock` too, since
      // lock() reads a lock it finds taken to judge whether it is stale, and that read of a FIFO waited for a writer on
      // the server's own thread.
      const file = linkedFileOf(dbPath);
      assertDirectoryOf(file);
      assertRegularFilesOrMissing(file, LIBREDB_SIDECAR_SUFFIXES);
      if (readOnlyProfile) {
        const snapshot = fileSnapshotOf(dbPath);
        return new LibreDBSession(dbPath, true, null, openReadOnly(dbPath), snapshot);
      }
      // An execution profile's open never creates the file or its lock; the editor's creates a missing file as a new
      // connection's store.
      const held = ctx.policy.readOnly ? acquireOperations(file) : acquireWriter(file);
      return new LibreDBSession(dbPath, false, held, held.db, null);
    } catch (error) {
      if (error instanceof LibreDBError) throw error;
      throw new LibreDBConnectionError(describeOpenError(dbPath, error));
    }
  }

  /** Release the file: the agent's own handle closes, a registry handle is let go of (./handles.ts). */
  close(): void {
    const db = this.db;
    if (db === null) return;
    this.db = null;
    this.kv = null;
    this.snapshotOf = null;
    const held = this.held;
    this.held = null;
    if (held === null) db.close();
    else release(held);
  }

  /**
   * The open handle, or the refusal of a call on a closed session. On a read-only handle, a handle is a snapshot of
   * what was committed when it opened, while the editor's writer keeps committing beside it, and a profiled handle lives
   * until the idle sweep. So before every read the file is looked at again and, when it changed, the snapshot is
   * reopened through the read-only adapter, so the agent's object reads see what the writer has committed. The
   * writable handle is the file's only writer and is always current.
   */
  private ensureConnected(): { db: Database; kv: Kv } {
    if (this.db === null || this.kv === null) throw new LibreDBConnectionError("The LibreDB session is closed");
    if (!this.readOnlyProfile) return { db: this.db, kv: this.kv };
    let current: string;
    let next: Database;
    try {
      current = fileSnapshotOf(this.dbPath);
      if (current === this.snapshotOf) return { db: this.db, kv: this.kv };
      next = openReadOnly(this.dbPath);
    } catch (error) {
      throw new LibreDBConnectionError(describeOpenError(this.dbPath, error));
    }
    this.db.close();
    this.db = next;
    this.kv = kvLens(next);
    this.snapshotOf = current;
    return { db: this.db, kv: this.kv };
  }

  // --------------------------------------------------------------------------
  // Schema & query
  // --------------------------------------------------------------------------

  /**
   * The one keyspace scan behind BOTH the object tree and the Tables panel.
   *
   * Sharing it is what keeps the two views consistent: the row count a namespace shows in the tree and the row count
   * the monitoring panel reports are the same number from the same pass, so neither can quietly disagree with the
   * other. `stopped` says that the scan hit one of its two ceilings, and where - the tree still lists the namespaces it
   * reached, while the Tables panel refuses (see `getTableStats`).
   */
  private scanGroups(
    db: Database,
    registry: CatalogRegistry,
  ): {
    groups: { name: string; rowCount: number; entry: CatalogEntry | undefined }[];
    stopped: ScanStop | undefined;
  } {
    // Count keys per scanned group, excluding the reserved catalog namespace.
    const groupCounts = new Map<string, number>();
    let scanned = 0;
    let names = 0;
    let stopped: ScanStop | undefined;
    // The reserved keys begin with U+0000, and there is one for each row and index, so the scan starts behind them;
    // only the empty key lies in front. '\u{10FFFF}' encodes above any UTF-8 text key the lenses produce.
    db.transact((tx) => {
      if (tx.get(new Uint8Array()) !== undefined) {
        scanned = 1;
        groupCounts.set("", 1);
      }
      for (const { key } of entriesOf(tx, Uint8Array.of(1), Buffer.from("\u{10FFFF}"))) {
        if (scanned >= LIBREDB_MAX_KEY_SCAN) {
          stopped = { keys: scanned, limit: `${LIBREDB_MAX_KEY_SCAN.toLocaleString("en-US")} keys` };
          break;
        }
        const name = this.groupName(key);
        const count = groupCounts.get(name) ?? 0;
        if (count === 0) names += name.length;
        if (names > LIBREDB_MAX_NAME_SCAN) {
          stopped = { keys: scanned, limit: `${formatBytes(LIBREDB_MAX_NAME_SCAN)} of names` };
          break;
        }
        groupCounts.set(name, count + 1);
        scanned++;
      }
    });

    // A cataloged namespace owns keys "<name>:..." (its rows live under that colon-prefix), so it is the scanned group
    // "<name>:*". Reconcile the two so a cataloged table/collection always appears even if its group name differs and
    // is rendered with the richer catalog-aware columns.
    const groups = [...groupCounts].map(([name, rowCount]) => ({
      name,
      rowCount,
      entry: this.catalogEntryFor(name, registry),
    }));
    // Surface cataloged namespaces that exist but have no scanned rows yet (an empty table/collection), so the catalog
    // view is complete.
    //
    // EVERY catalog entry, with no arm skipped, and that is standing ruling 5a rather than tidiness. This loop used to
    // skip `entry.kind === "kv"`, on the reasoning that the raw layer is never cataloged as a table - which is true of
    // what the package WRITES, and says nothing about what it can hold. The effect was that an entry of an arm this
    // provider does not model fell out of both the count and the listing whenever it held no keys, while an empty table
    // or collection was injected and listed: invisible in the tree with the badge agreeing with the folder, which is the
    // worst shape this epic has. `objectKindFor` is total, but a total mapping is worth nothing behind a filter that
    // decides which entries reach it, so the filter is gone and the mapping decides. An unmodelled entry lands on the
    // derived `keyspace` grouping and `columnsForGroup` gives it the raw key/value columns, so nothing is "upgraded" to
    // relational or document columns it does not have (#789).
    for (const [catalogName, entry] of registry) {
      const groupName = `${catalogName}:*`;
      if (groupCounts.has(groupName)) continue;
      groups.push({ name: groupName, rowCount: 0, entry });
    }

    return { groups, stopped };
  }

  /** Group key "user:1" under "user:*"; a key with no ":" is its own group. */
  private groupName(key: string): string {
    const colon = key.indexOf(":");
    return colon > 0 ? `${key.slice(0, colon)}:*` : key;
  }

  /**
   * True if `key` is in the database's reserved internal namespace (catalog metadata and any future reserved
   * sub-namespace). Uses the driver's pinned `isReservedKey` predicate, which tests the U+0000 marker, not a specific
   * prefix, instead of a hardcoded string, so the database can evolve its internal key layout without Studio silently
   * leaking it. Safe to hide: the database forbids user namespace names from starting with the marker
   * (assertUserName), so the predicate can never hide user data.
   */
  private isReserved(key: string): boolean {
    return isReservedKey(key);
  }

  /** The catalog entry that owns a scanned group, if any. A catalog entry named "users" owns the keys "users:..."
   * which group as "users:*", so strip the trailing ":*" to recover the namespace name and look it up. */
  private catalogEntryFor(groupName: string, registry: CatalogRegistry): CatalogEntry | undefined {
    // Only prefix groups ("<ns>:*") own a cataloged namespace. A bare single-key group (no colon) is raw kv and must
    // never be "upgraded" to relational / document columns, even if its name happens to match a catalog namespace.
    if (!groupName.endsWith(":*")) return undefined;
    return registry.get(LibreDBSession.namespaceOfGroup(groupName));
  }

  /**
   * The catalog namespace a scanned prefix group belongs to: `employees:*` -> `employees`.
   *
   * One spelling for the whole file, so the group-to-namespace mapping cannot be written one way where an entry is
   * LOOKED UP and another way where an object is ADDRESSED. Only ever called on a group name `catalogEntryFor` has
   * already accepted, which is why it can strip the two trailing characters unconditionally.
   */
  private static namespaceOfGroup(groupName: string): string {
    return groupName.slice(0, -2);
  }

  /**
   * The columns of one group, made catalog-aware:
   * - relational: the table's real columns + types (primary key marked), so the view reflects the declared schema
   *   rather than raw key/value.
   * - document: a generic id + document column pair (documents are schemaless).
   * - uncataloged (raw kv): the historical key (primary) + value columns.
   *
   * The kind is signalled by the columns themselves (real columns => relational; id and document => document; key and
   * value => raw kv), which is what the object model's declared kinds say outright.
   */
  private columnsForGroup(entry: CatalogEntry | undefined): ColumnSchema[] {
    if (entry?.kind === "relational" && entry.schema) {
      const { primaryKey, columns } = entry.schema;
      return Object.entries(columns).map(([colName, colType]) => ({
        name: colName,
        type: typeText(colType).replace(/\?$/, ""), // string | number | boolean | object (database ColumnType)
        nullable: typeText(colType).endsWith("?"),
        isPrimary: colName === primaryKey,
      }));
    }
    if (entry?.kind === "document") {
      return [
        { name: "id", type: "string", nullable: false, isPrimary: true },
        { name: "document", type: "object", nullable: true, isPrimary: false },
      ];
    }
    // Uncataloged raw kv namespace: keep the historical key/value view.
    return [
      { name: "key", type: "string", nullable: false, isPrimary: true },
      { name: "value", type: "string", nullable: true, isPrimary: false },
    ];
  }

  /** The console's run of `input`: its first command line, on the session's handle, answered with the rows of `page`. */
  query(input: string, page: PageBound = { unlimited: true }): LibreDBRows {
    // The held read-only handle serves the object reads; a write sent to it would latch it for all of them.
    if (this.readOnlyProfile) {
      throw new LibreDBRefusedBeforeSend(
        "A handle opened under the agent read-only profile answers statements through queryReadOnly only",
      );
    }
    return this.runCommand(this.ensureConnected(), input, page);
  }

  /**
   * One agent read, on a session opened under the agent read-only profile.
   *
   * The boundary is the handle, not the reader: the statement runs on a handle of its own, opened through the read-only
   * file adapter for this statement and closed after it, so no state, and no latch a refused write left, reaches the
   * next statement, and a write the reader somehow admitted would still fail with the file unchanged. Before that the
   * statement is read with the agent's form (`readLibreDBReadCommand`): one `get`, `prefix` or `range` on one line,
   * every write refused by name, so the model reads why.
   *
   * A result past the row or byte budget is refused, never cut, and the read stops there. The read runs in this
   * server's own thread and cannot be stopped midway for its time, so one that outran the time budget, the milliseconds
   * the call was handed, is refused when it ends, as SQLite's in-process fallback is.
   */
  queryReadOnly(statement: string, budget: LibreDBReadBudget, estimatesPlan: boolean): LibreDBRows {
    if (!this.readOnlyProfile) {
      throw new LibreDBRefusedBeforeSend(
        "Read-only execution requires a provider opened under the agent read-only profile",
      );
    }
    assertReadOnlyBudget(budget);
    if (estimatesPlan) {
      throw new LibreDBRefusedBeforeSend("LibreDB has no query plan: there is no plan to estimate for a command");
    }
    const reading = readLibreDBReadCommand(statement);
    if (!reading.ok) throw new LibreDBRefusedBeforeSend(reading.message);
    if (this.db === null) throw new LibreDBConnectionError("The LibreDB session is closed");
    const started = performance.now();
    const rows = this.readForAgent(reading.command, budget);
    const executionTime = Math.round(performance.now() - started);
    if (executionTime > budget.timeoutMs) {
      throw new LibreDBBudgetRefusal(
        `${TIME_BUDGET_PREFIX}: ${executionTime}ms > ${budget.timeoutMs}ms allowed`,
        "time-budget-refusal",
      );
    }
    return rows;
  }

  /** `command` on a read-only handle opened for it alone, bounded by the rows and the bytes of `budget`. */
  private readForAgent(command: LibreDBReadCommand, budget: LibreDBReadBudget): LibreDBRows {
    let db: Database;
    try {
      db = openReadOnly(this.dbPath);
    } catch (error) {
      throw new LibreDBConnectionError(describeOpenError(this.dbPath, error));
    }
    try {
      const store = kvLens(db);
      const nullable = nullableColumns(catalog(db));
      const values: [string, string][] = [];
      let bytes = 0;
      const holdToBytes = (total: number): void => {
        if (total <= budget.maxBytes) return;
        throw new LibreDBBudgetRefusal(
          `${BYTE_BUDGET_PREFIX}: ${total} bytes > ${budget.maxBytes} allowed`,
          "byte-budget-refusal",
        );
      };
      // Both budgets are asked before `text` makes anything of a value: whether there is room for one more row, and for
      // a large value whether there is room for its bytes. It is shown as it is stored, so its row takes no fewer.
      const add = (key: string, size: number, text: () => string | undefined): void => {
        if (this.isReserved(key)) return;
        if (values.length === budget.maxRows) {
          throw new LibreDBBudgetRefusal(
            `${ROW_BUDGET_PREFIX}: ${values.length + 1} rows > ${budget.maxRows} allowed; the read stops one key past the budget, so at least ${values.length + 1} keys match and the total is not known: narrow the prefix or the range`,
            "row-budget-refusal",
          );
        }
        if (size > BATCH_MAX_BYTES) holdToBytes(bytes + size);
        const stored = text();
        if (stored === undefined) return;
        const value = this.shownValue(nullable, key, stored, size);
        bytes += measureRowBytes({ key, value });
        holdToBytes(bytes);
        values.push([key, value]);
      };
      if (command.verb === "get") {
        const { key } = command;
        const size = db.transact((tx) => sizeOf(tx, key));
        add(key, size, () => store.get(key));
      } else {
        const { start, end } = rangeOf(store, command);
        db.transact((tx) => {
          for (const { key, value } of entriesOf(tx, start, end)) add(key, value.length, () => textOf(value));
        });
      }
      return { fields: ["key", "value"], values, rowCount: values.length };
    } catch (error) {
      // A key the kernel refuses (an empty prefix, a lone surrogate) is the statement's to repair, as in the editor.
      throw kernelFailure(error);
    } finally {
      db.close();
    }
  }

  /**
   * Run the first runnable command, skipping blank lines and `#` comment lines (`firstLibreDBCommandLine`). This lets
   * the schema-explorer "Generate Command" cheatsheet, a commented, multi-line template, run directly: a selected
   * command line runs as-is, and running the whole buffer runs its first real command.
   */
  private runCommand(connected: { db: Database; kv: Kv }, input: string, page: PageBound): LibreDBRows {
    const line = firstLibreDBCommandLine(input);
    if (line === "") {
      throw new LibreDBRefusedBeforeSend("No command to run (only comments or blank lines)");
    }
    const parts = this.tokenize(line);
    if (parts.length === 0) throw new LibreDBRefusedBeforeSend("Empty command");
    const verb = parts[0].toLowerCase();
    try {
      return this.dispatchCommand(connected, verb, parts, page);
    } catch (error) {
      // A kernel INVALID_ARGUMENT is bad user input (e.g. a lone-surrogate key or value the lenses reject), so present
      // it as a query error. Every other kernel code (CLOSED, FAILED, ...) is a storage/durability condition, kept as the
      // database kind with the kernel's words (`kernelFailure`).
      throw kernelFailure(error);
    }
  }

  private dispatchCommand(
    { db, kv: store }: { db: Database; kv: Kv },
    verb: string,
    parts: string[],
    page: PageBound,
  ): LibreDBRows {
    // The same command would run again for each page of its one answer, a put or a delete among them.
    if (!("unlimited" in page) && page.offset > 0 && verb !== "prefix" && verb !== "range") {
      throw new LibreDBRefusedBeforeSend(OFFSET_WITHOUT_PAGES);
    }
    switch (verb) {
      case "get": {
        if (parts.length < 2) throw new LibreDBRefusedBeforeSend("Usage: get <key>");
        const [, key] = parts;
        const { size, value } = db.transact((tx) => {
          const size = sizeOf(tx, key);
          refuseTooLarge(key, size);
          return { size, value: kvLens({ transact: (read) => read(tx) }).get(key) };
        });
        if (value === undefined) return { fields: ["key", "value"], values: [], rowCount: 0 };
        const shown = this.shownValue(nullableColumns(catalog(db)), key, value, size);
        return { fields: ["key", "value"], values: [[key, shown]], rowCount: 1 };
      }
      case "put": {
        if (parts.length < 3) throw new LibreDBRefusedBeforeSend("Usage: put <key> <value>");
        const { changed } = writeKey(db, store, parts[1], parts.slice(2).join(" "));
        return { fields: ["changed"], values: [[changed]], rowCount: changed };
      }
      case "delete": {
        if (parts.length < 2) throw new LibreDBRefusedBeforeSend("Usage: delete <key>");
        const { changed } = deleteKey(db, store, parts[1]);
        return { fields: ["changed"], values: [[changed]], rowCount: changed };
      }
      case "prefix": {
        if (parts.length < 2) throw new LibreDBRefusedBeforeSend("Usage: prefix <p>");
        return this.pageOf(rangeOf(store, { verb, prefix: parts[1] }), page);
      }
      case "range": {
        if (parts.length < 3) throw new LibreDBRefusedBeforeSend("Usage: range <start> <end>");
        return this.pageOf(rangeOf(store, { verb, start: parts[1], end: parts[2] }), page);
      }
    }
    // Reached only for verbs no case matched.
    throw new LibreDBRefusedBeforeSend(`Unknown command "${verb}". Supported: get, put, delete, prefix, range`);
  }

  /** Split on whitespace, honoring single/double quotes (`tokenizeLibreDBCommand`). */
  private tokenize(input: string): string[] {
    const parts = tokenizeLibreDBCommand(input);
    if (parts === null) throw new LibreDBRefusedBeforeSend(LIBREDB_UNMATCHED_QUOTE);
    return parts;
  }

  /**
   * Pretty-print a JSON value; leave non-JSON strings as-is.
   *
   * A value holding a number the round trip through JSON.parse would print differently is left as stored too: measured
   * on 0.2.2, a stored `{"n":9007199254740993}` was shown as `"n": 9007199254740992`, `12345678901234567890.12` as
   * 12345678901234567000 and `1e400` as null, and Copy, every export and an edit-and-put cycle then carried the rounded
   * value.
   */
  private renderValue(value: string): string {
    if (carriesLossyNumber(value)) return value;
    try {
      return JSON.stringify(JSON.parse(value), null, 2);
    } catch {
      return value;
    }
  }

  /** The stored `text` of `key`, `size` bytes, as a row shows it: one of more than 1 MiB as it is stored. */
  private shownValue(nullable: NullableColumns, key: string, text: string, size: number): string {
    return size > BATCH_MAX_BYTES ? text : this.renderValue(completed(nullable, key, text));
  }

  /**
   * The rows of `page` among the keys from `start` to `end`, about 1 MiB of them at a time. Each part is read when it is
   * asked for, in a transaction of its own that goes on behind the last key of the part before it, and no row is kept
   * between two. So each part is one committed state, no key comes twice, and what others write behind that key shows in
   * the next part. An ordinary page is one part, and answered whole with its count.
   */
  private pageOf({ start, end }: KeyRange, page: PageBound): LibreDBRows {
    const pageApplied = !("unlimited" in page);
    let { limit: left, offset: skip } = "unlimited" in page ? { limit: Infinity, offset: 0 } : page;
    let from = start;
    /** The size of the next row as Studio was told it, 0 where it was told none. */
    let told = 0;
    /** Whether it was told without a row, which it takes once: the next part has to begin with one. */
    let owesRow = false;
    const next = (): RowBatch => {
      const { db } = this.ensureConnected();
      const nullable = nullableColumns(catalog(db));
      const rows: [string, string][] = [];
      let size = 0;
      return db.transact((tx): RowBatch => {
        for (const { key, bytes, value } of entriesOf(tx, from, end)) {
          // Never surface the database's reserved internal namespace in query results.
          if (this.isReserved(key)) continue;
          if (skip > 0) {
            skip -= 1;
            continue;
          }
          refuseTooLarge(key, value.length);
          // Studio is told the size of a large row first, and makes room for it before it asks for the row. The row it
          // was told of may be gone by then, and a larger one in its place.
          if (value.length >= BATCH_MAX_BYTES && value.length > told && !owesRow) {
            told = value.length;
            owesRow = rows.length === 0;
            from = bytes;
            return { rows, done: false, nextRowBytes: told };
          }
          told = 0;
          owesRow = false;
          const shown = this.shownValue(nullable, key, textOf(value), value.length);
          rows.push([key, shown]);
          left -= 1;
          if (left === 0) break;
          size += key.length + shown.length;
          if (size >= BATCH_MAX_BYTES) {
            from = behind(bytes);
            return { rows, done: false };
          }
        }
        return { rows, done: true };
      });
    };
    const first = next();
    const answer = { fields: ["key", "value"], values: first.rows, rowCount: first.rows.length, pageApplied };
    if (first.done) return answer;
    let held: RowBatch | undefined = first;
    const read = (): RowBatch => {
      const part = held ?? next();
      held = undefined;
      return part;
    };
    return { ...answer, read };
  }

  // --------------------------------------------------------------------------
  // Object model (#789)
  //
  // Every read below goes through the handle the open already holds, and nothing here calls `open` a second time. That
  // is not style: `open({ path })` takes an exclusive `<path>.lock` sidecar and a second open of the same file throws
  // `LOCKED`. A second handle opened for an object read would lock the session out of its own database (./handles.ts).
  // --------------------------------------------------------------------------

  /**
   * No containers, because the engine has none.
   *
   * A LibreDB database is one file holding one flat namespace: there is no catalog, no schema, no keyspace and no
   * numbered database to select, so every object is addressed at the root container and this answers the empty array.
   * The manifest's object model declares no container level to match.
   */
  listContainers(): Container[] {
    this.ensureConnected();
    return [];
  }

  /**
   * THE single enumerator behind all three object methods, and the seam standing ruling 5f is held on.
   *
   * The rule is that the listing must contain exactly what the count counted. On a SQL engine that is a warning about
   * two `WHERE` clauses drifting apart; here there is no statement layer at all, so the seam is a METHOD: this one reads
   * the catalog and walks the keyspace, and `countObjects`, `listObjects` and `describeObject` all read what it returns
   * and nothing else. A count is the LENGTH of the array its own kind was given, so there is no second scan with a
   * different bound for the badge and the folder to disagree in.
   *
   * It reads through `scanGroups`, which is the same pass `getTableStats()` and `getOverview()` make, so the panels and
   * the object model cannot report a different inventory of the same file.
   *
   * TWO COUNTS OF DIFFERENT KINDS COME OUT OF THIS, and the difference is written down rather than smoothed over.
   * `table` and `collection` are enumerated from the CATALOG, which `catalog()` reads whole as an eager snapshot, so
   * those two counts are populations: `scanGroups` injects a cataloged namespace the scan never reached, which is how
   * the empty table `vacancies` is counted and listed at all. `keyspace` is enumerated from a scan bounded at
   * `LIBREDB_MAX_KEY_SCAN` keys and `LIBREDB_MAX_NAME_SCAN` characters of names, so on a file larger than either bound
   * its count is a SAMPLE SIZE and not a population.
   * `KindCount` has a state that says so, and `countObjects` puts it on that kind alone once `stopped` is set: this
   * session answers a floor and two populations in one record.
   *
   * Every declared kind is seeded with an empty array BEFORE any group is placed, so a kind holding nothing lands as an
   * empty listing and a `{ count: 0 }` badge rather than disappearing from the record.
   */
  private enumerate(container: readonly string[]): {
    byKind: Record<string, LibreDBEnumeratedObject[]>;
    stopped: ScanStop | undefined;
  } {
    const { db } = this.ensureConnected();
    const registry: CatalogRegistry = catalog(db);
    const { groups, stopped } = this.scanGroups(db, registry);

    const byKind: Record<string, LibreDBEnumeratedObject[]> = {};
    for (const kind of LIBREDB_OBJECT_KINDS) byKind[kind.id] = [];

    for (const { name: groupName, rowCount, entry } of groups) {
      const kind = objectKindFor(entry);
      // EVERY object is ADDRESSED BY ITS GROUP, cataloged or derived, and the catalog name addresses nothing (#789).
      //
      // The catalog name is the string the catalog keys the table under and the one `table()` and `doc()` take. That
      // is true about the ENGINE'S API and false about this address: standing ruling 2 says the last path segment is
      // the identifier that is UNIQUE WITHIN ITS PARENT, and a catalog name cannot be, because the catalog and the raw
      // keyspace are one namespace. Measured on @libredb/libredb 0.2.2: a bare key `notes` and a document collection
      // `notes` coexist in one file - `assertUserName` forbids `:` in a namespace name and nothing forbids a raw key
      // equal to one - and they are two objects rather than one listed twice, because `doc(db, "notes").all()` yields
      // the collection's documents and not the bare key, while `kv.get("notes")` answers the bare value with the
      // collection intact.
      //
      // The GROUP name is unique within the parent by construction rather than by luck: every group comes from one
      // grouping pass over one keyspace, and the injected `<name>:*` for a cataloged namespace the scan never reached
      // is only pushed when that group is absent.
      const segment = groupName;
      byKind[kind].push({
        object: {
          path: [...container, segment],
          // The LABEL is the group, deliberately, and it is allowed to differ from the last path segment (standing
          // ruling 2). The label spells a cataloged namespace `employees:*` rather than `employees`, and that is the
          // spelling a generated command needs: `get employees` is an exact-key read of a key nobody stored, which
          // answers zero rows and no error (#518).
          name: groupName,
          kind,
          // The keys this bounded walk SAW under the namespace, which is a sample rather than a total on a file larger
          // than `LIBREDB_MAX_KEY_SCAN` or `LIBREDB_MAX_NAME_SCAN`.
          rowCount,
        },
        entry,
        groupName,
        rowCount,
      });
    }

    for (const objects of Object.values(byKind)) {
      objects.sort((left, right) => comparePaths(left.object.path, right.object.path));
    }
    // `stopped` travels out with the objects rather than being re-derived by a caller: the count, the rows and the
    // claim about how complete they are then all come from one pass.
    return { byKind, stopped };
  }

  /**
   * How many objects of each declared kind the file holds.
   *
   * There is no `{ unavailable }` state on this engine, and that is a measurement rather than an omission. Every kind
   * is counted from ONE read, `catalog()` plus the keyspace walk, made on a handle this session already holds - there
   * is no per-kind command that a deployment might not have, the way `FUNCTION LIST` is missing on three Redis-wire
   * relatives. A failure of that read is a kernel storage condition, and this session's settled answer to one is to let
   * it propagate with the kernel's own words intact (`kernelFailure`), not to report every folder as unavailable.
   */
  countObjects(container: readonly string[]): Record<string, KindCount> {
    assertContainerPath(container);
    const { byKind, stopped } = this.enumerate(container);
    const counts: Record<string, KindCount> = {};
    // Over the DECLARATION, so every declared kind gets an entry whatever the file holds and no group can add a folder
    // the manifest never declared.
    for (const kind of LIBREDB_OBJECT_KINDS) {
      const count = byKind[kind.id].length;
      // TWO SHAPES IN ONE RECORD, which is the whole reason the fourth state is per kind: the two cataloged kinds stay
      // exact numbers in the same answer where the derived one becomes a floor, and only once the walk actually stopped
      // short.
      counts[kind.id] =
        stopped && kind.id === SCAN_DERIVED_KIND_ID ? { count, sampledFrom: keyScanSample(stopped) } : { count };
    }
    return counts;
  }

  listObjects(container: readonly string[], kind: string): DatabaseObject[] {
    // The DECLARATION answers "is this a kind of mine", never the presence of a reader below.
    this.assertDeclaredKind(kind);
    assertContainerPath(container);
    return this.enumerate(container).byKind[kind].map((enumerated) => enumerated.object);
  }

  /**
   * What one object of one KIND is made of.
   *
   * The KIND decides, and nothing here reads the name to work out what it is holding. That matters on this engine
   * rather than being a principle recited: a cataloged document collection and a bare raw key may carry the SAME
   * string, measured, and the fixture holds that pair - `notes` is a collection of one document and also a key with a
   * value. Asking the catalog what `notes` is would describe one of them twice.
   *
   * `indexes` are the ones the catalog records on a table or a collection; a derived grouping has none. `foreignKeys`
   * is empty for every kind, a fact about the engine rather than an unfinished read: the catalog records nothing that
   * references another namespace (`declaresForeignKeys: false`).
   *
   * An object the current read no longer holds RAISES rather than answering an empty shape: every kind here is
   * enumerated from the same read, so checking costs nothing, and an empty shape would claim a table that was never
   * cataloged or a grouping whose last key is gone.
   */
  describeObject(objectPath: readonly string[], kind: string): ObjectDetail {
    this.assertDeclaredKind(kind);
    // The one shape a LibreDB object path has, the name alone at the root container. Studio's host bounds a describe
    // path not at all, so this check is the session's own, in the words Studio's shared check wrote for the legacy
    // provider.
    if (objectPath.length !== 1) {
      throw new LibreDBQueryError(`A LibreDB "${kind}" path is [name], received ${JSON.stringify(objectPath)}`);
    }
    const name = objectPath[0];
    const { byKind, stopped } = this.enumerate([]);
    const found = byKind[kind].find((enumerated) => enumerated.object.path[enumerated.object.path.length - 1] === name);
    if (found === undefined) {
      throw new LibreDBQueryError(
        `LibreDB holds no "${kind}" named ${JSON.stringify(name)} (the catalog and a ` +
          `${(stopped?.keys ?? LIBREDB_MAX_KEY_SCAN).toLocaleString("en-US")}-key scan were read)`,
      );
    }
    return this.objectDetailOf(objectPath, found);
  }

  /**
   * One enumerated object turned into one `ObjectDetail`, shared by the single and the bulk read.
   *
   * One function because a caller joins the two answers together: two copies of this mapping would be two chances for
   * the bulk read to spell a cataloged table's columns differently from the single read of the same table. It goes
   * through `columnsForGroup`, so both surfaces describe one group one way.
   */
  private objectDetailOf(objectPath: readonly string[], enumerated: LibreDBEnumeratedObject): ObjectDetail {
    return {
      path: [...objectPath],
      columns: this.columnsForGroup(enumerated.entry),
      indexes: indexesOf(enumerated.entry),
      foreignKeys: [],
    };
  }

  /**
   * Columns for EVERY object of one kind in the file, from ONE enumeration (#789).
   *
   * ONE PASS for the whole folder, which is the entire reason this method exists. There is no statement layer on this
   * engine, so the N+1 the inventory route removed would not come back here as 5000 round trips but as 5000 KEY WALKS:
   * `describeObject` calls `enumerate()`, and a body that looped it would scan the file once per object.
   *
   * NO KIND ON THIS ENGINE ANSWERS AN EMPTY BATCH FOR WANT OF COLUMNS: all three declared kinds are `role: "relation"`
   * and `columnsForGroup` answers real columns for each of them.
   *
   * TWO BOUNDS, AND THE ANSWER NAMES WHICHEVER BIT. The caller's `limit` is applied to the SORTED enumeration and
   * reports the caller's own number. The key walk's own cap is a bound this session did not choose on this call, and it
   * is reported too, on an unbounded read as readily as on a bounded one, because a cap nobody can see is the defect
   * `truncated` exists to prevent. It is reported on the DERIVED kind alone, which is the same rule `countObjects`
   * applies to `KindCount.sampledFrom` and for the same measured reason: `catalog()` is read whole as an eager snapshot,
   * so `table` and `collection` are populations however far the key walk got.
   *
   * THE CUT IS OURS AND THE WALK IS THE ENGINE'S, which is the reverse of every SQL engine in #789, where a `LIMIT` cuts
   * under the server's collation and the sort is ours. There is no `LIMIT` to push down here - `scanGroups` has to reach
   * the end of the keyspace before it knows which GROUPS exist at all, and it appends a cataloged namespace the walk
   * never saw after that - so the enumeration is sorted with `comparePaths` and cut afterwards.
   */
  describeObjects(container: readonly string[], kind: string, limit?: number): ObjectDetailBatch {
    // The four guards, in the reference's order: the DECLARATION first, because an undeclared kind is a fact about the
    // engine and an empty answer is a claim about the data; then the container, through the same reader `listObjects`
    // uses.
    this.assertDeclaredKind(kind);
    assertContainerPath(container);
    if (limit !== undefined && (!Number.isInteger(limit) || limit < 1)) {
      // Not clamped and not ignored. A 0 would answer nothing while reporting a truncation the caller never asked for,
      // and a fraction cannot cut a list; both are caller mistakes and neither has a right answer to guess at.
      throw new LibreDBQueryError(
        `A LibreDB bulk column read limit must be a positive whole number, received ${limit}`,
      );
    }

    const { byKind, stopped } = this.enumerate(container);
    const enumerated = byKind[kind];
    const bounded = limit !== undefined && enumerated.length > limit;
    const details = (bounded ? enumerated.slice(0, limit) : enumerated).map((object) =>
      this.objectDetailOf(object.object.path, object),
    );

    // Only the DERIVED kind can be short because of the walk. The two cataloged kinds come from the whole catalog, so
    // marking them would teach a reader to discount a number that is exact.
    const scanBound = kind === SCAN_DERIVED_KIND_ID ? stopped : undefined;
    if (!bounded && scanBound === undefined) return { details };
    const reasons = [
      ...(bounded ? [callerBoundTruncationReason(limit)] : []),
      ...(scanBound ? [scanBoundReason(scanBound)] : []),
    ];
    // The CALLER's limit whenever the caller set one that bit; otherwise the number this read actually produced. On
    // that arm the bound applied is a key-walk budget and not an object count, so there is no object count to report;
    // `reason` is what carries the truth.
    return { details, truncated: { limit: bounded ? limit : details.length, reason: reasons.join(", and ") } };
  }

  /** One spelling of the declaration check, so two methods cannot refuse by two rules. */
  private assertDeclaredKind(kind: string): ComposedObjectKind {
    const spec = LIBREDB_OBJECT_KINDS.find((declared) => declared.id === kind);
    if (spec === undefined) throw new LibreDBQueryError(`LibreDB declares no object kind "${kind}"`);
    return spec;
  }

  // --------------------------------------------------------------------------
  // Monitoring
  //
  // Each panel answers a real measurement or is ABSENT with this engine's own sentence (D24 / #477). Nothing here
  // reports a figure the file does not hold.
  // --------------------------------------------------------------------------

  /**
   * Health keeps ANSWERING where the monitoring panels refuse.
   *
   * Studio's Test Connection calls this and the connection dialog's save is gated on that request, so a health check
   * that threw what `getActiveSessions()` throws would lock the embedded engine out of the product (#455). The two
   * fields it fills with `[]` are a liveness summary, not the panels: the Sessions and Queries panels are the surfaces
   * obliged to say what could not be read.
   */
  getHealth(): HealthInfo {
    this.ensureConnected();
    return {
      activeConnections: 1,
      databaseSize: this.fileSizeHuman(),
      cacheHitRatio: CACHE_HIT_RATIO_UNAVAILABLE,
      slowQueries: [],
      activeSessions: [],
    };
  }

  getOverview(): DatabaseOverview {
    const { db } = this.ensureConnected();
    const registry = catalog(db);
    const sizeBytes = this.fileSizeBytes();
    const { groups, stopped } = this.scanGroups(db, registry);
    return {
      version: this.dbVersion,
      uptime: "-",
      activeConnections: 1,
      maxConnections: 1,
      // "N/A", not formatBytes(0): moves with the figure, so a read that never answered does not print a confident
      // "0 Bytes" beside the Storage tab's own absence message (#546).
      databaseSize: sizeBytes === undefined ? "N/A" : formatBytes(sizeBytes),
      ...(sizeBytes === undefined ? {} : { databaseSizeBytes: sizeBytes }),
      // Counted from the same key walk every other surface on this engine reads, rather than from a second
      // enumeration: `scanGroups` is what `listObjects` and `countObjects` walk, so the Overview card and the object
      // tree cannot disagree about how many groups this file holds.
      tableCount: groups.length,
      ...(stopped && { tableCountSampledFrom: keyScanSample(stopped) }),
      // From the catalog, as the Indexes panel's rows are.
      indexCount: [...registry.values()].reduce((count, entry) => count + indexesOf(entry).length, 0),
    };
  }

  /** ABSENT with its reason rather than an empty list: see `LIBREDB_ACTIVE_SESSIONS_REFUSAL`. */
  getActiveSessions(): never {
    throw new LibreDBQueryError(LIBREDB_ACTIVE_SESSIONS_REFUSAL);
  }

  /**
   * A real measurement: one key-count per namespace, from the object tree's own scan.
   *
   * This panel used to answer `[]` on a database with tables - the embedded engine is the zero-config first run, so
   * that empty table was the first monitoring dashboard many users ever saw. The count is honest because a namespace's
   * rows ARE its keys (`employees:1`, `articles:a1`); the bytes are not, so `tableSize*`/`indexSize*` stay absent and
   * `totalSize` carries the "N/A" placeholder the Storage tab already gates on (`tableSizeKnown`, #469).
   * Before the Tables cards gated on it too, summing those zeros drew "0 B / Total" over a database with bytes on
   * disk (measured 2026-08-25: 1,878 file bytes, five namespaces).
   */
  getTableStats(): TableStats[] {
    const { db } = this.ensureConnected();
    const { groups, stopped } = this.scanGroups(db, catalog(db));
    // A count cut off by the cap is short by an unknown amount, so refuse instead.
    if (stopped) throw new LibreDBQueryError(tableStatsTruncated(stopped));

    return groups
      .map(({ name, rowCount, entry }) => ({
        // LibreDB has no schema namespace. The column carries the namespace's LENS - relational / document / kv - which
        // is the one thing the catalog declares about it, so the panel says something true instead of a filler "main".
        schemaName: entry?.kind ?? "kv",
        tableName: name,
        rowCount,
        totalSize: "N/A",
        totalSizeBytes: 0,
      }))
      .sort((a, b) => b.rowCount - a.rowCount);
  }

  /**
   * The indexes the catalog records. The library measures neither an index's size nor its use, so the size is "N/A" and
   * the required `scans` is 0, as the SQLite package answers them.
   */
  getIndexStats(): IndexStats[] {
    return [...catalog(this.ensureConnected().db)].flatMap(([namespace, entry]) =>
      indexesOf(entry).map(({ name, columns, unique }) => ({
        schemaName: entry.kind,
        tableName: `${namespace}:*`,
        indexName: name,
        columns,
        isUnique: unique,
        isPrimary: false,
        indexSize: "N/A",
        scans: 0,
      })),
    );
  }

  getStorageStats(): StorageStats[] {
    this.ensureConnected();
    return [
      {
        name: "File",
        location: this.dbPath,
        size: this.fileSizeHuman(),
        // `StorageStats.sizeBytes` is a required number with no optional counterpart (unlike
        // `DatabaseOverview.databaseSizeBytes` above), so an absent read is coerced to 0 here rather than propagated.
        sizeBytes: this.fileSizeBytes() ?? 0,
      },
    ];
  }

  // --------------------------------------------------------------------------
  // Helpers
  // --------------------------------------------------------------------------

  /**
   * Absent, not 0, when the size genuinely cannot be read (#546): `statSync` throwing for any reason - a file not yet
   * created, a permission refusal, anything else - is the same "no figure arrived" to a caller, and
   * `DatabaseOverview.databaseSizeBytes` is optional exactly so that can be said rather than faked as a measured zero.
   * `getStorageStats()` coerces this back to 0 at its own call site, because its `sizeBytes` is a required field with
   * no optional counterpart.
   */
  private fileSizeBytes(): number | undefined {
    try {
      return fs.statSync(this.dbPath).size;
    } catch {
      return undefined;
    }
  }

  private fileSizeHuman(): string {
    const sizeBytes = this.fileSizeBytes();
    return sizeBytes === undefined ? "N/A" : formatBytes(sizeBytes);
  }
}

/**
 * Map a kernel open() failure to a user-actionable message. The kernel's `LibreDbError.code` is its stable
 * contract (messages may be reworded between releases), so branch on the code, never on message text. Codes that cannot
 * occur at open time (CLOSED, NESTED_TRANSACTION, ...) fall through to the generic wrapper together with non-kernel
 * errors.
 */
function describeOpenError(dbPath: string, error: unknown): string {
  // Already in the package's words: a store that does not fit in the server's memory (./memory.ts).
  if (error instanceof LibreDBError) return error.message;
  // Only an execution profile's open can meet a missing file: the editor's open creates it.
  if ((error as NodeJS.ErrnoException | null)?.code === "ENOENT") {
    return `The LibreDB file ${dbPath} does not exist. The agent opens an existing file only and creates none.`;
  }
  if (error instanceof LibreDBNotAStoreError) return LIBREDB_NOT_A_DATABASE;
  if (error instanceof LibreDbError) {
    switch (error.code) {
      case "LOCKED":
        return LIBREDB_LOCKED;
      case "NOT_A_DATABASE":
        return LIBREDB_NOT_A_DATABASE;
      case "UNSUPPORTED_VERSION":
        return "The file was written by a newer version of LibreDB than this Studio supports. Upgrade the LibreDB provider package (@libredb/provider-libredb), which carries the engine.";
      case "CORRUPT_WAL":
        return `The LibreDB write-ahead log is corrupt mid-file; refusing to open so no data is destroyed. (${error.message})`;
      // no default: open-time codes only; anything else keeps the kernel message below
    }
  }
  return `Failed to open LibreDB file: ${error instanceof Error ? error.message : String(error)}`;
}
