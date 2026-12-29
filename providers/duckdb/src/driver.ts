/**
 * DuckDB driver seam (issue #424), moved from Studio's tree (src/lib/db/providers/sql/duckdb/client.ts at 1689df5c3).
 *
 * Everything that knows `@duckdb/node-api` exists lives in this file, in ./run.ts and in ./cells.ts: here the
 * driver's load, the instance and connection lifecycle, the read-only open and the one shape the
 * rest of the package consumes, there a text on its way and the reading of its rows. The seam guard
 * (tests/unit/seam-guard.test.ts) fails when the driver's vocabulary appears anywhere else under the
 * package's `src/`: the session's logic is engine logic, not driver logic.
 *
 * THE DRIVER'S LOAD. The package's build (build-steps.mjs) bundles `@duckdb/node-api` into
 * `dist/duckdb/api.cjs` beside the entry, its bindings package replaced by the package's own
 * loader (native/bindings.cjs), which requires this platform's addon from `dist/duckdb/<target>/`,
 * where the build copies each declared target's addon and the library it links. The entry
 * imports the bundle by that literal path, which the lock records and the import closure
 * admits; the addons are the manifest's `runtime.native` targets, which admission admits in
 * Studio's bundled providers directory alone.
 *
 * The import is DYNAMIC and lives in the default argument of `loadDuckDBDriver`, never at
 * module scope. That is not a style choice: each bindings package ships a ~70 MB shared
 * library that a top-level import would load into every process that so much as admits the
 * package - Studio's host at boot, before any DuckDB connection is opened. A `import type`
 * for the driver's own types is fine and is used below: types are erased, so they load
 * nothing. The session hands the load in (`openDuckDBClient`'s `load`), so the package's
 * tests run the same driver from its npm package, where the source tree has no bundle.
 *
 * Measured facts this seam encodes (DuckDB v1.5.5 / @duckdb/node-api 1.5.5-r.4,
 * 2026-08-27, and recorded in `.duckdb-measured.md`):
 *
 * - `getRowObjects()` throws on `JSON.stringify` ("Do not know how to serialize a
 *   BigInt"), so the driver's JSON converter is the only one the rows are read with. It is
 *   not a preference: the API route serializes every result.
 * - `columnNames()` and `columnTypes()` answer even for an EMPTY row set, and the rows
 *   carry no column information at all, so columns are read from the result
 *   rather than from the first row.
 * - `getRowObjectsJson()` keys a repeated column `a:1` (`deduplicatedColumnNames()`),
 *   while `columnNames()` lists `a` twice, and a column the statement itself named `a:1`
 *   collides with that key and loses its value (measured 2026-10-07, @duckdb/node-api
 *   1.5.5-r.4). So the rows are read as arrays, with the same conversion of each value,
 *   and keyed by position under `uniqueFieldNames`.
 * - `access_mode: 'READ_ONLY'` refuses writes to the attached database AND refuses to
 *   create a missing file, but on its own it is not a filesystem sandbox: `COPY ... TO`,
 *   `read_text('/etc/hostname')` and `glob('/etc/*')` all succeeded on a handle whose
 *   `INSERT` was refused in the same session. `enable_external_access: 'false'` is what
 *   closes that, independently of `access_mode`: a WRITABLE handle with it set refuses every
 *   file route while `CREATE`/`INSERT` on the database still run (measured on v1.5.5-r.5),
 *   which is the editor's denied posture (non-admin DuckDB file access). It is passed alongside - see
 *   `openDuckDBClient`.
 * - With `autoinstall_known_extensions` and `autoload_known_extensions` at their defaults,
 *   opening a SQLite file made the engine fetch the ~34 MB `sqlite_scanner` extension from
 *   extensions.duckdb.org, attach the file and checkpoint its WAL (#1404). Both are off on
 *   every handle, and a file without DuckDB's header is refused before the engine sees it.
 * - A read-only open of a file this process already holds read-write opens on Linux and macOS
 *   and is refused on Windows (`IO Error: Cannot open file "<path>": The process cannot access
 *   the file because it is being used by another process.`, windows-latest, CI run 47643337025).
 *   The read-only handle is never handed the writer instead; its refusal is answered in a plain
 *   sentence (`describeOpenFailure`, told whether this process writes the file).
 */

import type { DuckDBConnection, DuckDBInstance } from "@duckdb/node-api";
import { staysTextWarning, type Warning } from "@libredb/provider-sdk/calls";
import { keyRowsByPosition } from "@libredb/provider-sdk/rows";
import * as fs from "node:fs";
import * as os from "node:os";
import { join } from "node:path";
import {
  ConnectionError,
  describeOpenFailure,
  givenUpNotice,
  isGivenUp,
  outOfMemory,
  QueryError,
  withGivenUp,
} from "./errors";
import { assertRegularFilesOrMissing, readRegularFileStart } from "./files";
import { type DatabaseMemory, type MemoryPart, SharedMemory } from "./memory";
import { DuckDBRun, type RunDriver, type RunHost, type RunOptions, Turns } from "./run";

/** What the package reads of the driver module, as `@duckdb/node-api` exports it and the built bundle's `module.exports` holds it. */
export interface DuckDBDriver extends RunDriver {
  readonly DuckDBInstance: typeof DuckDBInstance;
}

// ============================================================================
// Neutral result shape
// ============================================================================

/**
 * One statement's outcome, in the vocabulary the rest of the provider speaks.
 *
 * `rows` are the JSON projections the driver's JSON converter makes, which survive serialization:
 * BIGINT, HUGEINT and DECIMAL arrive as decimal STRINGS, LIST as an array, STRUCT as an
 * object, INTERVAL as `{months, days, micros}` and UUID as a string.
 */
export interface DuckDBStatementResult {
  /**
   * The names `rows` are keyed under, one per column in the order the engine declared them,
   * present even for an empty row set: the declared names through `uniqueFieldNames`, so a
   * repeated name comes back as `a`, `a (2)` and each column keeps its own value.
   */
  columnNames: string[];
  /** DuckDB's own type text per column, positionally aligned with `columnNames`. */
  columnTypes: string[];
  rows: Record<string, unknown>[];
  /** Rows a DML statement changed, as the engine counted them. */
  rowsChanged: number;
  /** What the rows have to say of themselves, where they do. */
  warnings?: readonly Warning[];
}

/**
 * The provider's handle on one open database.
 *
 * A single connection for the caller's statements, deliberately: DuckDB is embedded and
 * in-process, there is no pool to size, and what a statement leaves behind (a `USE`, a
 * setting, a temporary table) is the connection's. So the statements of a handle run one
 * after the other, and one waits while the rows of the one before it are still being read.
 */
export interface DuckDBClient {
  /** The resolved path this handle holds, or `:memory:`. */
  readonly path: string;
  /** True when the instance was opened read-only AND with external access disabled. */
  readonly readOnly: boolean;
  /** Sends a caller's text, whose rows are read as they are asked for. */
  start(sql: string, options?: RunOptions): DuckDBRun;
  /** Cancels what is left to run of the texts sent under `id`, and answers whether anything was. */
  cancel(id: string): boolean;
  /** Runs a text of the package's own and answers all its rows. */
  run(sql: string, params?: unknown[]): Promise<DuckDBStatementResult>;
  /**
   * Roll back a transaction that the texts of `scope` left open on this connection, and
   * say whether there was one to roll back (D71). Where none of them can have begun one
   * the engine is not asked, so the answer waits for nobody (`Turns` in ./run.ts).
   *
   * It lives on the client rather than in the provider because DuckDB v1.5.5 publishes
   * NO transaction-state reading, so the only answer available is the engine's own
   * refusal of the ROLLBACK, and reading a driver error is driver vocabulary. Measured
   * 2026-08-27 and re-measured 2026-09-13 on v1.5.5 / @duckdb/node-api 1.5.5-r.4:
   * `current_transaction_id()` answers in both states (a new id per implicit
   * transaction outside one, the transaction's own id inside), `transaction_timestamp()`
   * is an alias of `get_current_timestamp()`, and the client context object carries only
   * a connection id. `duckdb_functions()` lists no other candidate.
   */
  endOpenTransaction(scope: string): Promise<boolean>;
  /** Stops every statement of this handle and closes it. */
  close(): Promise<void>;
}

export interface DuckDBOpenOptions {
  /** The agent read-only profile: `READ_ONLY` and external access disabled. */
  readOnly: boolean;
  /**
   * The editor on an existing file this process cannot write (a `:ro` mount, a file mode
   * 0444, a file of another user). Opened `READ_ONLY`: a read-write open of such a file
   * answers "Permission denied" and cannot read it at all (measured on v1.5.5), while this
   * is still the editor. On its own it leaves the filesystem around the file reachable; the
   * denied editor posture pairs it with `denyExternalAccess` (see below).
   */
  unwritableFile?: boolean;
  /**
   * The denied editor posture (non-admin DuckDB file access): open a WRITABLE editor handle, but with
   * `enable_external_access: 'false'` so no statement reaches the network, or a file other than
   * the database's own and the handle's private temp directory (see `openDuckDBClient`). It is
   * what every non-admin role gets, and every role on a seed a non-admin role can use
   * (the open's `policy.allowExternalFileAccess`, which Studio derives). Distinct from `readOnly`, which also closes file
   * access but makes the database itself read-only; this keeps the editor's writes and takes
   * only the statement-level file reach away, never the choice of the database file itself.
   * Composes with `unwritableFile` (`READ_ONLY` plus external access off). An admin editor
   * with full reach leaves it unset.
   */
  denyExternalAccess?: boolean;
}

// ============================================================================
// Rollback reading
// ============================================================================

/**
 * DuckDB's own words for "you asked me to roll back and there is nothing open".
 *
 * Measured on v1.5.5: `ROLLBACK` on a connection with no transaction answers
 * "TransactionContext Error: cannot rollback - no transaction is active", and the
 * connection is untouched by the refusal: the very next statement runs normally. That
 * is what makes an attempted rollback a safe way to ASK the question on an engine that
 * publishes no other reading of it (see `DuckDBClient.endOpenTransaction`).
 */
const NO_TRANSACTION_MARKER = "cannot rollback - no transaction is active";

// ============================================================================
// The driver's absence
// ============================================================================

/**
 * The opening of the package's loader's refusal on a platform the manifest declares no target for
 * (native/bindings.cjs words it so).
 */
const NO_TARGET_PREFIX = "The DuckDB provider package carries no native addon for ";

/** The file name of every target's addon, as the loader requires it from `dist/duckdb/<target>/`. */
const ADDON_FILE = "duckdb.node";

/**
 * What an operator is told when this build does not carry this platform's addon.
 *
 * It names the remedy, which is the only reason this message exists: the -alpine-slim image's
 * bundled step leaves the package's native files out (its variant of Studio's bundled list,
 * `--variant alpine-slim`), so on that tag the load is expected to fail, and the operator needs
 * to be told which tags do carry it. They are that image's single biggest removable item: an
 * addon and a ~64 MB `libduckdb.so` per platform, 22 MB of the compressed image (measured on
 * 2026-09-18). Before the driver moved into this package, Studio's Debian image published
 * that day also carried 71 MB of musl DuckDB bindings no glibc process could load.
 */
function driverAbsentMessage(): string {
  return (
    `DuckDB is not available in this deployment: the DuckDB driver's native addon for ${process.platform}-${process.arch} is not in this build. ` +
    "The libredb-studio -alpine-slim image leaves it out to stay small; the default and -alpine tags ship it. " +
    "Use one of those tags, or a build for this platform, to open DuckDB connections."
  );
}

/**
 * The absence of this platform's addon, told apart from every other load failure (issue #840).
 *
 * Raw, the failure reads as "Cannot find module './linux-x64-musl/duckdb.node' Require stack:
 * - /app/providers/...", which answers neither question and prints the deployment's own file
 * layout into a browser toast.
 *
 * NARROW ON PURPOSE. Only a resolution failure that NAMES THE ADDON FILE, and the loader's own
 * refusal of a platform with no declared target, are translated; anything else answers null and
 * is re-raised untouched by the caller. "DuckDB is not in this build" is a false statement about
 * a corrupt addon, a library the addon cannot link or another module going missing, and it would
 * send the operator off to change tags over an unrelated fault.
 */
export function describeDriverAbsence(error: unknown): ConnectionError | null {
  if (!(error instanceof Error)) return null;
  if (error.message.startsWith(NO_TARGET_PREFIX)) return new ConnectionError(driverAbsentMessage());

  const code = (error as Error & { code?: unknown }).code;
  const unresolved = code === "MODULE_NOT_FOUND" || code === "ERR_MODULE_NOT_FOUND";
  if (!unresolved || !error.message.includes(ADDON_FILE)) return null;

  return new ConnectionError(driverAbsentMessage());
}

/**
 * The driver import, behind its own function so the absence path has a seam.
 *
 * The loader is a parameter with a default rather than a module-scope import:
 * making a real import fail is not something a test can arrange, and both arms
 * of the catch below are load-bearing. The default is the one the built package
 * uses: the bundle the build writes beside the entry (see the file header).
 */
export async function loadDuckDBDriver(
  // The bundle is CommonJS, whose `module.exports` an ES import answers as `default` (Node.js's documented
  // interoperability), so the driver is read there rather than from named exports a minified bundle does not declare.
  load: () => Promise<DuckDBDriver> = async () => (await import("./duckdb/api.cjs")).default,
): Promise<DuckDBDriver> {
  try {
    return await load();
  } catch (error) {
    const absence = describeDriverAbsence(error);
    if (absence) throw absence;
    throw error;
  }
}

// ============================================================================
// The file must be a DuckDB database
// ============================================================================

/** DuckDB's in-memory target. Accepted wherever a path is, and never touched on disk. */
export const MEMORY_TARGET = ":memory:";

/** Where every DuckDB database file, an encrypted one included, carries `DUCK` (measured on v1.5.5). */
const DUCKDB_MAGIC_OFFSET = 8;
const DUCKDB_MAGIC = "DUCK";

/** The 16 bytes every SQLite database file starts with (https://www.sqlite.org/fileformat2.html). */
const SQLITE_HEADER = "SQLite format 3\0";

/**
 * The files DuckDB keeps beside a database file, the names its file allow-list admits with it: the WAL
 * it replays when it opens the file, and the two it moves that WAL through.
 */
const DUCKDB_SIDECAR_SUFFIXES = [".wal", ".wal.checkpoint", ".wal.recovery"] as const;

/**
 * Refuse an existing file that is not a DuckDB database, before the engine opens it (#1404).
 *
 * The engine does not refuse one: it recognises a SQLite file and attaches it through the
 * `sqlite_scanner` extension, installing that from the network when it is missing and
 * checkpointing the SQLite WAL into the file, and the connection then reports success on
 * a database that is not DuckDB's. Reading the header first leaves the file untouched.
 *
 * Before the header is read, a path that exists and is not a regular file (a FIFO, a socket,
 * a device, a directory) is refused as an open failure: opening a FIFO for reading waits for
 * a writer that never comes, and this read is synchronous, so it froze the server. So is such a
 * file at one of the engine's own names beside it: a FIFO `.wal` held the engine's open on a
 * threadpool thread for good (`assertRegularFilesOrMissing`). The header read itself opens
 * without waiting and refuses from the descriptor, so a FIFO renamed onto the path after that
 * check is refused too rather than read (`readRegularFileStart`). A path that cannot be read
 * here (missing, unreadable) is left to the engine, which creates the missing file or names the
 * failure in its own words.
 */
function assertDuckDBFile(path: string): void {
  if (path === MEMORY_TARGET) return;
  let header: Buffer | null;
  try {
    assertRegularFilesOrMissing(path, DUCKDB_SIDECAR_SUFFIXES);
    header = readRegularFileStart(path, SQLITE_HEADER.length);
  } catch (error) {
    throw describeOpenFailure(error, path, false);
  }
  if (header === null) return;

  const magic = header.subarray(DUCKDB_MAGIC_OFFSET, DUCKDB_MAGIC_OFFSET + DUCKDB_MAGIC.length);
  if (magic.toString("latin1") === DUCKDB_MAGIC) return;

  if (header.toString("latin1") === SQLITE_HEADER) {
    throw new ConnectionError(
      `${path} is a SQLite database file, not a DuckDB database file. Open it with a SQLite connection. DuckDB did not open it, so it is unchanged.`,
    );
  }
  throw new ConnectionError(
    `${path} is not a DuckDB database file: a DuckDB file carries "${DUCKDB_MAGIC}" at byte ${DUCKDB_MAGIC_OFFSET}, and this one does not. DuckDB did not open it, so it is unchanged.`,
  );
}

// ============================================================================
// Open
// ============================================================================

/**
 * On every handle: no extension is fetched or loaded behind the user's back, and none
 * from outside DuckDB's own signed set (#1404).
 */
const EXTENSION_POLICY = {
  autoinstall_known_extensions: "false",
  autoload_known_extensions: "false",
  allow_community_extensions: "false",
};

/**
 * The private temp directory a handle with external access off opens with: made under the operating
 * system's temp directory with `mkdtemp` (mode 0700), and removed when the handle closes.
 *
 * A failure is refused in a sentence of its own rather than left as the raw `ENOENT ... mkdtemp`: the
 * full-reach editor still opens in the same deployment, because it makes no such directory, so the raw
 * error reads like a fault of the database. There is no fallback to the engine's shared default, which
 * is the directory the private one exists to keep this handle out of.
 */
async function makePrivateTempDirectory(path: string): Promise<string> {
  const parent = os.tmpdir();
  try {
    return await fs.promises.mkdtemp(join(parent, "libredb-duckdb-"));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new ConnectionError(
      `Could not open DuckDB database ${path}: a handle with file and network access off keeps its temporary files in a private directory, and creating one under ${parent} failed: ${message}. Make that directory writable for the Studio process, or point TMPDIR (TEMP on Windows) at one that is.`,
    );
  }
}

/**
 * The engine options for one open; `openDuckDBClient` says why each is there.
 *
 * Composed from the posture rather than enumerated per profile, so the four handles the
 * provider opens are the four combinations of two independent facts:
 *
 * - `access_mode: 'READ_ONLY'` when the database itself must not be written: the agent
 *   read-only profile (`readOnly`) or an editor on a file this process cannot write
 *   (`unwritableFile`).
 * - `enable_external_access: 'false'` when no statement may reach the network, or a file other than
 *   the database's own and the handle's private temp directory: the agent profile (`readOnly`) or
 *   the denied editor (`denyExternalAccess`).
 *
 * So: agent read-only = both; full-reach editor = neither; denied editor = external access off,
 * database still writable; denied editor on an unwritable file = both.
 *
 * `privateTempDir` is passed for a handle whose external access is off, and it goes into the map
 * BEFORE `enable_external_access` on purpose: the engine refuses a `temp_directory` set after that
 * ("Failed to set config", measured). See `openDuckDBClient` for why the handle needs a private one.
 *
 * The memory and the threads are the same at every open of this process, since the cache compares the
 * whole configuration: what a database may take while others are open is set once it is open (./memory.ts).
 */
function openConfig(
  options: DuckDBOpenOptions,
  privateTempDir: string | null,
  memory: SharedMemory,
): Record<string, string> {
  const config: Record<string, string> = {
    ...EXTENSION_POLICY,
    memory_limit: `${memory.budget}B`,
    threads: String(memory.threads),
    async_threads: String(ASYNC_THREADS * memory.threads),
    allocator_bulk_deallocation_flush_threshold: FLUSH_THRESHOLD,
  };
  if (options.readOnly || options.unwritableFile) config.access_mode = "READ_ONLY";
  // Must precede `enable_external_access` below: once that is off the engine refuses a temp_directory.
  if (privateTempDir !== null) config.temp_directory = privateTempDir;
  if (options.readOnly || options.denyExternalAccess) config.enable_external_access = "false";
  return config;
}

/**
 * From which size on DuckDB has its allocator give freed memory back to the system before it takes more. Its default,
 * 512 MiB, is all that a small server has. Measured on a page of 33 MB out of documents of 20 KB, whose vectors take
 * 40 MB each: at a limit of 128 MiB DuckDB took 230, and takes 192 with this.
 */
const FLUSH_THRESHOLD = "16MiB";

/**
 * The threads DuckDB makes for reads that wait, beside each one that computes: its own ratio, which it takes from the
 * machine's processors and not from the threads it was given. On a machine of 24 it made 96 of them for every open
 * database, 3 MiB of the kernel's memory each time, and a local file was read no faster than with one.
 */
const ASYNC_THREADS = 4;

/** What a handle has of its open database. */
interface Connections {
  readonly instance: DuckDBInstance;
  /** The connection its statements run on. */
  readonly statements: DuckDBConnection;
  /** The one the database's memory is set and read on, which a result still being read on the other would hold up. */
  readonly settings: DuckDBConnection;
}

/**
 * The bytes of rows DuckDB makes ahead of their reader, outside of its memory limit: 10 MiB by its default, for each
 * result that waits. A tenth of it is no slower to read.
 */
const STREAM_BYTES = 2 ** 20;

/** What a database has in memory beside the blocks it cached of its file and of remote ones, which it drops at once. */
const KEPT_SQL =
  "SELECT coalesce(sum(memory_usage_bytes), 0)::DOUBLE FROM duckdb_memory() WHERE tag NOT IN ('BASE_TABLE', 'EXTERNAL_FILE_CACHE')";

/** What a statement is answered whose handle is closed, and one that was under way then. */
const HANDLE_CLOSED = "This DuckDB connection was closed.";

/** What this process gives its DuckDB databases (./memory.ts). */
const SERVER_MEMORY = new SharedMemory();

/**
 * One database of this process with every handle on it: the handle that opened it, or all that write the same file and
 * share its database through DuckDB's instance cache (see `openDuckDBClient`).
 */
class OpenDatabase implements DatabaseMemory {
  private readonly handles = new Set<Handle>();
  /** The connections of the handles that have the database open, on any of which it can be asked. */
  private readonly open = new Set<Connections>();
  private readonly part: MemoryPart;
  /** The private temp directory, from the first open that needs one until the last handle is gone. */
  private tempDirectory: Promise<string> | undefined;
  /** Settles once every question so far has its answer. */
  private asked: Promise<unknown> = Promise.resolve();
  /** Settles once every failure so far has been looked into (`recover`). */
  private recovery: Promise<void> = Promise.resolve();
  /** Settles once every handle has let go of the database that DuckDB gave up last. */
  private lettingGo: Promise<unknown> | undefined;

  constructor(
    readonly path: string,
    readonly options: DuckDBOpenOptions,
    readonly memory: SharedMemory,
    /** What it is entered as in `WRITTEN`, where every handle on the file is given the same database. */
    private readonly writtenAs?: string,
  ) {
    this.part = memory.part(this);
  }

  join(handle: Handle): void {
    this.handles.add(handle);
  }

  /** Takes `handle`, which has the database open no more, off it. The last one takes the private temp directory along. */
  async leave(handle: Handle): Promise<void> {
    if (!this.handles.delete(handle) || this.handles.size > 0) return;
    if (this.writtenAs !== undefined) WRITTEN.delete(this.writtenAs);
    // `force` makes an already-gone directory a no-op; anything else is raised rather than swallowed. One that could not
    // be made is not there to remove, and the open that needed it has said so.
    await this.tempDirectory?.then(
      (made) => fs.rmSync(made, { recursive: true, force: true }),
      () => {},
    );
  }

  /** Opens the database for one handle, once no handle holds one that DuckDB gave up. */
  async connect({ DuckDBInstance: Instance }: DuckDBDriver): Promise<Connections> {
    await this.lettingGo;
    const { path, options } = this;
    assertDuckDBFile(path);
    const config = openConfig(options, await this.privateTempDirectory(), this.memory);
    let instance: DuckDBInstance | undefined;
    let statements: DuckDBConnection | undefined;
    try {
      instance =
        this.writtenAs === undefined ? await Instance.create(path, config) : await Instance.fromCache(path, config);
      statements = await instance.connect();
      await statements.run(`SET streaming_buffer_size = '${STREAM_BYTES}B'`);
      const connections = { instance, statements, settings: await instance.connect() };
      if (this.open.size === 0) this.part.opened();
      this.open.add(connections);
      return connections;
    } catch (error) {
      statements?.disconnectSync();
      instance?.closeSync();
      const failure = outOfMemory(error, this.memory.budget);
      throw describeOpenFailure(failure, path, options.readOnly, options.readOnly && isWritten(path));
    }
  }

  /** Closes what `connect` answered. */
  async disconnect(connections: Connections): Promise<void> {
    // DuckDB writes the last changes into the file as it closes it, and has its part of the memory for that.
    const over = await this.part.work();
    this.open.delete(connections);
    // One of the questions may be on its way on these connections.
    await this.asked;
    connections.statements.disconnectSync();
    connections.settings.disconnectSync();
    connections.instance.closeSync();
    over();
    if (this.open.size === 0) this.part.closed();
  }

  /** Begins a work on the open database (`MemoryPart.work`). */
  work(): Promise<() => void> {
    return this.part.work();
  }

  async kept(): Promise<number> {
    const [[kept]] = await (await this.ask(KEPT_SQL)).getRowsJson();
    return Number(kept);
  }

  async limit(bytes: number): Promise<void> {
    await this.ask(`SET GLOBAL memory_limit = '${bytes}B'`);
  }

  /**
   * Looks into a failure: where DuckDB has given the database up (see `openDuckDBClient`), every handle lets go of it,
   * since only one that nobody holds can be opened anew. One failure after the other, so that a second one of the same
   * cause finds that done, and closes nothing that was opened since.
   */
  recover(): Promise<void> {
    this.recovery = this.recovery.then(async () => {
      if (!(await this.isGivenUp())) return;
      this.lettingGo = Promise.all([...this.handles].map((handle) => handle.letGo()));
      await this.lettingGo;
    });
    return this.recovery;
  }

  private async isGivenUp(): Promise<boolean> {
    try {
      await this.ask("SELECT 1");
      return false;
    } catch (error) {
      return isGivenUp(error);
    }
  }

  /** Sends one of the texts above, on a connection where no caller's result ever stands open. */
  private async ask(sql: string): Promise<Awaited<ReturnType<DuckDBConnection["run"]>>> {
    const [connections] = this.open;
    if (connections === undefined) throw new Error(HANDLE_CLOSED);
    const answer = connections.settings.run(sql);
    this.asked = Promise.allSettled([this.asked, answer]);
    return answer;
  }

  /** The private temp directory of a database with external access off, which all its handles share, or null. */
  private async privateTempDirectory(): Promise<string | null> {
    if (!this.options.readOnly && this.options.denyExternalAccess !== true) return null;
    this.tempDirectory ??= makePrivateTempDirectory(this.path);
    return this.tempDirectory;
  }
}

/**
 * The databases of the files this process writes, which every handle that writes the file shares: one for the handles
 * with external access off and one for the others, since the instance cache compares the configuration. Each is here from
 * before its first handle opens it until its last has closed it.
 */
const WRITTEN = new Map<string, OpenDatabase>();

/**
 * Whether this process writes the file at `path`. By the path string, so another spelling of the same file (a link, a
 * short name) misses it and its refusal reads as the generic open failure, still a refusal.
 */
function isWritten(path: string): boolean {
  return [...WRITTEN.values()].some((database) => database.path === path);
}

/** The database that a handle on `path` with `options` joins (see `openDuckDBClient`). */
function databaseFor(path: string, options: DuckDBOpenOptions, memory: SharedMemory): OpenDatabase {
  // One writer per file: a read-write open of a file shares the database of every other on it.
  const isWriter = !options.readOnly && options.unwritableFile !== true && path !== MEMORY_TARGET;
  if (!isWriter) return new OpenDatabase(path, options, memory);
  const key = `${options.denyExternalAccess === true ? "denied" : "full"} ${path}`;
  const database = WRITTEN.get(key) ?? new OpenDatabase(path, options, memory, key);
  WRITTEN.set(key, database);
  return database;
}

/** The whole answer of `run`, which has its first part. */
export async function readWhole(run: DuckDBRun): Promise<DuckDBStatementResult> {
  const rows: Record<string, unknown>[] = [];
  await readRows(run, (row) => rows.push(row));
  return answerOf(run, rows);
}

/** Reads `run`, which has its first part, to its end. `take` is handed each row, and ends the read where it throws. */
export async function readRows(run: DuckDBRun, take: (row: Record<string, unknown>) => void): Promise<void> {
  // oxlint-disable-next-line no-await-in-loop -- each read answers the rows after the one before.
  while (!(await readPart(run, take)));
}

/** Reads the next part, and answers whether it was the last. Its rows are let go before the one after it is asked for. */
async function readPart(run: DuckDBRun, take: (row: Record<string, unknown>) => void): Promise<boolean> {
  const { rows, done } = await run.read();
  for (const row of keyRowsByPosition(run.columnNames, rows, (message) => new QueryError(message))) take(row);
  return done;
}

/** The answer of `run`, which was read to its end, with `rows` as what it had. */
export function answerOf(run: DuckDBRun, rows: Record<string, unknown>[]): DuckDBStatementResult {
  const { columnNames, columnTypes, rowsChanged } = run;
  const texts = columnNames.filter((_, place) => run.textPlaces.has(place));
  return {
    columnNames,
    columnTypes,
    rows,
    rowsChanged,
    ...(texts.length === 0 ? {} : { warnings: [staysTextWarning(texts)] }),
  };
}

/** One session's handle on its database (`DuckDBClient`), and the host of its runs. */
class Handle implements DuckDBClient, RunHost {
  readonly path: string;
  readonly readOnly: boolean;
  readonly turns = new Turns();
  /** What the handle has of the open database, from the moment it is being opened. */
  private connections: Promise<Connections> | undefined;
  private isClosed = false;
  /**
   * What a caller's next statement is answered, where DuckDB gave the database up since the last one. It is for the
   * scope that had the connection to itself, where one had, since the transaction it may have had open is gone.
   */
  private notice: { readonly error: ConnectionError; readonly scope: string | undefined } | undefined;

  constructor(
    private readonly driver: DuckDBDriver,
    private readonly database: OpenDatabase,
  ) {
    this.path = database.path;
    this.readOnly = database.options.readOnly;
    database.join(this);
  }

  start(sql: string, options?: RunOptions): DuckDBRun {
    const run = new DuckDBRun(this, this.driver, sql, options);
    const { notice } = this;
    if (notice !== undefined && (notice.scope ?? options?.scope) === options?.scope) {
      run.stop(notice.error);
      this.notice = undefined;
    }
    return run;
  }

  cancel(id: string): boolean {
    const cancelled = this.turns.runs.filter((run) => run.options.id === id).map((run) => run.cancel());
    return cancelled.includes(true);
  }

  async run(sql: string, params?: unknown[]): Promise<DuckDBStatementResult> {
    const run = new DuckDBRun(this, this.driver, sql, { params, isOwn: true });
    await run.firstPart();
    return readWhole(run);
  }

  async endOpenTransaction(scope: string): Promise<boolean> {
    try {
      return this.turns.mayFind(scope) && (await this.rollBack(scope));
    } finally {
      // The scope sends nothing more, so what it was still to be told is for whoever comes next.
      if (this.notice?.scope === scope) this.notice = { ...this.notice, scope: undefined };
    }
  }

  private async rollBack(scope: string): Promise<boolean> {
    try {
      await new DuckDBRun(this, this.driver, "ROLLBACK", { scope, isOwn: true }).firstPart();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      // Only the engine's own "there was nothing to roll back" is an answer. Anything
      // else is a real failure and is raised: a rollback that failed for another
      // reason has left the connection in a state this seam must not paper over.
      const isNone = message.includes(NO_TRANSACTION_MARKER);
      this.turns.ended(scope, !isNone);
      if (isNone) return false;
      throw error;
    }
    this.turns.ended(scope, false);
    return true;
  }

  async close(): Promise<void> {
    this.isClosed = true;
    try {
      await this.disconnect(() => new ConnectionError(HANDLE_CLOSED));
    } finally {
      await this.database.leave(this);
    }
  }

  /** The connections of this handle, made where it has none: at first, and after DuckDB gave the database up. */
  async open(): Promise<Connections> {
    if (this.isClosed) throw new ConnectionError(HANDLE_CLOSED);
    this.connections ??= this.database.connect(this.driver);
    try {
      return await this.connections;
    } catch (error) {
      this.connections = undefined;
      throw error;
    }
  }

  async work(): Promise<{ readonly connection: DuckDBConnection; readonly over: () => void }> {
    const { statements: connection } = await this.open();
    return { connection, over: await this.database.work() };
  }

  async failed(run: DuckDBRun, error: unknown): Promise<unknown> {
    const { path, database, connections } = this;
    const failure = outOfMemory(error, database.memory.budget);
    await database.recover();
    // Where DuckDB gave the database up, the handle has let go of what the statement ran on, if it got that far.
    if (connections === undefined || this.connections === connections || this.isClosed) return failure;
    // The caller whose statement failed is told with that failure, and not again.
    if (run.options.isOwn !== true) this.notice = undefined;
    // A statement that found the database given up has done nothing, and what it was given up for is another's.
    const isInMemory = path === MEMORY_TARGET;
    return isGivenUp(error) ? givenUpNotice(isInMemory, run.mayHaveWritten) : withGivenUp(failure, isInMemory);
  }

  /** Lets go of a database that DuckDB gave up, and has the handle's caller told so once. */
  async letGo(): Promise<void> {
    const { turns, path } = this;
    const isInMemory = path === MEMORY_TARGET;
    const isTold = turns.runs.some((run) => run.options.isOwn !== true && turns.admits(run));
    if (!isTold) this.notice = { error: givenUpNotice(isInMemory, false), scope: turns.scope };
    await this.disconnect((run) => givenUpNotice(isInMemory, run.mayHaveWritten));
  }

  /** Stops every run with its `reason`, and closes the connections once the call that was under way has ended. */
  private async disconnect(reason: (run: DuckDBRun) => ConnectionError): Promise<void> {
    for (const run of this.turns.runs) run.stop(reason(run));
    const turn = this.turns.take();
    await turn.come;
    const { connections } = this;
    this.connections = undefined;
    try {
      // Where the open failed there is nothing to close, and the one who asked for it is told.
      const opened = await connections?.catch(() => undefined);
      if (opened !== undefined) await this.database.disconnect(opened);
    } finally {
      this.turns.closed();
      turn.end();
    }
  }
}

/**
 * Open one DuckDB database and hand back the neutral handle.
 *
 * Seven options are passed on EVERY handle, and two more on the read-only profile.
 * Everything else DuckDB can be configured with is left at its default on purpose: a
 * setting this provider chose would have to be defended per deployment.
 *
 * - `memory_limit`, `threads`, `async_threads` and
 *   `allocator_bulk_deallocation_flush_threshold` - DuckDB runs in Studio's process, so what
 *   it takes is taken from everybody who uses the server. ./memory.ts says how much of the
 *   server's memory the databases of the process share, and how.
 * - `autoinstall_known_extensions: 'false'` and `autoload_known_extensions: 'false'` - no
 *   extension is fetched from the network or loaded because a statement or a file
 *   happened to need one (#1404). An explicit `INSTALL` and `LOAD` still work, and a
 *   session can `SET` either back on; the engine's own refusal names both routes.
 *   Neither stops an extension ALREADY installed on the host from being loaded to attach
 *   a file it recognises (measured), which is why `assertDuckDBFile` runs first.
 * - `allow_community_extensions: 'false'` - a community extension is third-party native
 *   code DuckDB does not vet, so `INSTALL x FROM community` is refused ("doesn't have a
 *   valid signature", measured). Unlike the two above it cannot be turned back on inside
 *   a session: `SET` and `SET GLOBAL` answer "Cannot change allow_community_extensions
 *   setting while database is running" (measured). `allow_unsigned_extensions` is already
 *   off by default and is fixed at open the same way, so only DuckDB's own signed
 *   extensions can load on any handle.
 *
 * Two more options draw the two boundaries, each passed independently of the other:
 *
 * - `access_mode: 'READ_ONLY'` - no write reaches the attached database. Passed on the agent
 *   read-only profile (`readOnly`) and on an editor file this process cannot write
 *   (`unwritableFile`).
 * - `enable_external_access: 'false'` - no statement reaches the filesystem AROUND the
 *   database, except the two places the engine still allow-lists (see the private temp
 *   directory below). Passed on the agent profile (`readOnly`) AND on the denied editor
 *   (`denyExternalAccess`, non-admin DuckDB file access). It is drawn here rather than in the statement guard
 *   because a name denylist cannot see a quoted function name (`"read_text"(...)`), a bare
 *   path in `FROM` (DuckDB's replacement scan makes `FROM '/tmp/x.csv'` a `read_csv_auto`),
 *   or a statement smuggled through a string literal. Measured on v1.5.5: every one of those
 *   forms answers `Permission Error: Cannot access file "..." - file system operations are
 *   disabled by configuration`, while ordinary reads of the attached database, `duckdb_*()`
 *   catalog reads, `pragma_database_size()` and `pragma_storage_info()` are untouched - and,
 *   on a writable handle with external access off, `CREATE`/`INSERT`/`UPDATE`/`DELETE` and
 *   `ATTACH ':memory:'` still run, which is what makes the denied editor read-write.
 *
 * Both are fixed at OPEN and neither can be undone by a later statement: `SET`
 * and `SET GLOBAL enable_external_access = true` both answer `Invalid Input Error:
 * Cannot enable external access while database is running` (measured). That is the
 * property that lets the postures rely on them - `SET memory_limit` IS allowed on a
 * read-only handle, so "the engine refuses to be reconfigured" is not a given.
 *
 * A handle with external access off also gets a PRIVATE temp directory, created here with
 * `mkdtemp` (mode 0700) and removed when it closes. DuckDB still allow-lists a denied handle's own
 * temp directory, and the default for every `:memory:` database in the process is the shared
 * `<cwd>/.tmp`: without a private one, a denied `:memory:` handle could `glob`, `read_blob` and
 * `COPY ... TO` another session's spill files there (measured). A private per-handle directory makes
 * `allowed_directories` that directory alone. The full-reach editor keeps the engine default, since
 * it can reach any file regardless. What such a handle still reaches is exactly what the engine
 * allow-lists, measured on v1.5.5-r.5: that private directory (a `COPY ... TO`, a `read_csv` or an
 * `ATTACH` of a new file inside it succeeds, and it goes with the handle), and the database's own file
 * names, the file and its `.wal`, `.wal.checkpoint` and `.wal.recovery` siblings, which for `:memory:`
 * are four fixed names in the process directory. When the operating system's temp directory cannot be
 * used, the open is refused (`makePrivateTempDirectory`) rather than given the shared default.
 *
 * ONE WRITER PER FILE. A read-write open of a file (neither `readOnly` nor `unwritableFile`)
 * goes through DuckDB's own instance cache, `DuckDBInstance.fromCache`, which hands every
 * open of this process on one file and with one configuration the same database, and refuses
 * an open of the same file under another configuration while any instance holds it ("Can't
 * open a connection to same database file with a different configuration than existing
 * connections", measured on v1.5.5-r.5); once every instance on the file is closed, another
 * configuration opens. A second `DuckDBInstance.create` on a file this process holds read-write
 * opens instead, and the two keep their own catalogs and checkpoints over one file, so one
 * loses the other's rows: Studio opens a session per caller (Test Connection beside an editor,
 * for one), so the writers of one file share one database here (`OpenDatabase`). The writers of
 * the denied posture share their private temp directory too, made by the first and removed with
 * the last, since the directory is part of the configuration the cache compares. An open that is
 * read-only, and `:memory:`, which is its own database per open, keep `create` and a directory of
 * their own.
 *
 * A read-only open is never handed the writer: it is its own `READ_ONLY` handle with external
 * access off. Linux and macOS open it beside this process's writer; Windows refuses it
 * (`IO Error: Cannot open file "<path>": The process cannot access the file because it is being
 * used by another process.`, measured on windows-latest, CI run 47643337025). The databases that
 * are written are known here (`isWritten`), so a read-only open that fails with an
 * `IO Error` while the file is written is answered in the plain sentence `describeOpenFailure`
 * gives that refusal: the file is open read-write in the editor, and the read-only session can
 * open it once that session is disconnected or closed.
 *
 * A DATABASE THAT DUCKDB GIVES UP. After a failure it cannot undo, a commit that ran out of memory
 * for one, DuckDB answers every statement on the database with "database has been invalidated because
 * of a previous fatal error", and opens the file anew only once nothing in the process holds it. So
 * after every failure the database is asked whether it still answers. Where it does not, each of its
 * handles stops its statements and lets go of it, and opens it again with the next statement. What was
 * committed is in the file; the settings, the temporary tables and the attached databases of a session
 * are gone, so the one whose statement failed is told with that failure, and every other session with
 * its next statement, which is not run.
 *
 * So the handle has three editor postures and the agent one:
 *
 * - AGENT READ-ONLY (`readOnly`): both options. The database is read-only and no statement
 *   reaches a file beyond the two allow-listed places above.
 * - FULL-REACH EDITOR (neither extra option): an admin's editor connection, where `COPY ... TO`
 *   and `read_csv_auto('...')` are features rather than escapes; measured unaffected. On a
 *   file it cannot write it adds `access_mode` alone (`unwritableFile`).
 * - DENIED EDITOR (`denyExternalAccess`): writable, but `enable_external_access: 'false'`, so
 *   the database is editable and no statement reaches the network or a file beyond the two
 *   allow-listed places above. Every non-admin role gets it, and every role on a seed a
 *   non-admin role can use. On a file it cannot write it also carries `access_mode`
 *   (`unwritableFile`).
 */
export async function openDuckDBClient(
  path: string,
  options: DuckDBOpenOptions,
  load?: () => Promise<DuckDBDriver>,
  memory: SharedMemory = SERVER_MEMORY,
): Promise<DuckDBClient> {
  // Inside the function, never at module scope - see the file header. Through
  // loadDuckDBDriver so that a deployment without the addon says so (#840).
  const driver = await loadDuckDBDriver(load);
  const database = databaseFor(path, options, memory);
  const handle = new Handle(driver, database);
  try {
    await handle.open();
  } catch (error) {
    // The open failed, so nothing will ever close this handle.
    await database.leave(handle);
    throw error;
  }
  return handle;
}
