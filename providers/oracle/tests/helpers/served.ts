/**
 * The record as Studio's host reaches it, for the package's tests: served through the SDK's `serve` over a fake
 * `oracledb` driver, opened with an editor's or an agent-mode policy, and every answer and refusal read as the host
 * reads it.
 *
 * THE FAKE DRIVER. `mock.module("oracledb")` replaces the driver for the whole process, so a test file that imports this
 * helper runs alone in its own process (the runner runs every file so). The fake keeps the shapes the session reads: a
 * pool with its counts whose connections, like the standalone ones `oracledb.getConnection` opens, answer `execute`
 * with rows and their metadata, or with a result set read in batches, and `break`, `ping`, `commit`, `rollback` and
 * `close`. What a statement answers is the test's (`fake.answer`); every statement sent is logged with the connection
 * it was sent on and its options, so a test asserts what reached the driver. As measured on 23.26.4, a break that comes
 * while no call is under way, or for one the server had answered (`late`), fails the next round trip instead.
 *
 * The agent user's check is modelled, not answered from a table: `SYS.USER_USERS` answers the user `AGENT` with
 * `fake.readOnly` as its READ_ONLY (YES by default), and every other statement of the check answers no row, which is a
 * user the check admits.
 */
import { mock } from "bun:test";
import type { EnvDeclaration } from "@libredb/provider-sdk/manifest";
import {
  type CallContext,
  type ConnectionFieldValues,
  defineProvider,
  encodedRowBytes,
  envReader,
  type ExecuteAnswer,
  type OpenContext,
  type OpenPolicy,
  type ProviderImpl,
} from "@libredb/provider-sdk/calls";
import { PROVIDER_ERROR_KEY } from "@libredb/provider-sdk/errors";
import { type ServedHandle, serve } from "@libredb/provider-sdk/testing";
import manifest from "../../libredb-provider.json" with { type: "json" };
import { AGENT_PRINCIPAL_STATEMENTS } from "../../src/agent-read";
import { ORACLE_FUNCTIONS } from "../../src/overlay";
import { oracleProviderImpl } from "../../src/provider";

/** One column of a fake result: its name, and what else the driver reports of it where a test states that. */
export type FakeColumn = string | ({ readonly name: string } & Readonly<Record<string, unknown>>);

/** A fake result set: its columns and its rows, each positional under them. */
export interface FakeTable {
  readonly columns: readonly FakeColumn[];
  readonly rows: readonly (readonly unknown[])[];
  /** Runs as a fetch reaches the server, before the rows after the first `at` are answered; `count` were asked for. */
  readonly onFetch?: (at: number, count: number, connection: FakeConnection) => Promise<void> | void;
}

/** What a statement answers: a result set, the rows it changed, an error it fails with, or a hold for a break. */
export type FakeAnswer =
  | { readonly table: FakeTable }
  | { readonly rowsAffected: number }
  | { readonly implicit: readonly FakeTable[] }
  | { readonly fails: Error }
  | "hold";

/** One statement the driver was sent: its text, its binds, its options and the connection it was sent on. */
export interface SentStatement {
  readonly sql: string;
  readonly binds: unknown;
  readonly options: Readonly<Record<string, unknown>>;
  readonly connection: FakeConnection;
}

/** The fake driver's state, which every test resets with `resetFake`. */
export interface FakeDriver {
  /** What a statement the session sends answers; the default answers no row. */
  answer: (sql: string) => FakeAnswer;
  /** The agent user's READ_ONLY, as `SYS.USER_USERS` answers it. */
  readOnly: "YES" | "NO";
  readonly sent: SentStatement[];
  /** The connect strings whose service the listener does not know: a pool on one fails its first borrow. */
  readonly unknownServices: Set<string>;
  readonly pools: FakePool[];
  readonly poolAttributes: Readonly<Record<string, unknown>>[];
  /** Every connection opened by `oracledb.getConnection`, outside any pool. */
  readonly standalone: FakeConnection[];
  /** Resolves with the statement once a held statement reached the driver. */
  held: Promise<string>;
}

const OUT_FORMAT_ARRAY = 4001;

let releaseHeld: (sql: string) => void = () => {};

function defaultAnswer(): FakeAnswer {
  return { table: { columns: [], rows: [] } };
}

export const fake: FakeDriver = {
  answer: defaultAnswer,
  readOnly: "YES",
  sent: [],
  unknownServices: new Set(),
  pools: [],
  poolAttributes: [],
  standalone: [],
  held: new Promise(() => {}),
};

/** Puts the fake driver back to its defaults, its logs emptied. */
export function resetFake(): void {
  fake.answer = defaultAnswer;
  fake.readOnly = "YES";
  fake.sent.length = 0;
  fake.unknownServices.clear();
  fake.pools.length = 0;
  fake.poolAttributes.length = 0;
  fake.standalone.length = 0;
  fake.held = new Promise((resolve) => {
    releaseHeld = resolve;
  });
}

/** A user's cancel, as the server answers it. */
const cancelled = () =>
  Object.assign(new Error("ORA-01013: user requested cancel of current operation"), { errorNum: 1013 });

const metaDataOf = (table: FakeTable): Record<string, unknown>[] =>
  table.columns.map((column) => (typeof column === "string" ? { name: column } : { ...column }));

/** A result set of `connection` as the driver answers it, for a statement and for a cursor within its rows. */
function resultSetOf(connection: FakeConnection, table: FakeTable, outFormat: unknown = OUT_FORMAT_ARRAY) {
  const metaData = metaDataOf(table);
  let at = 0;
  let fetching = false;
  return {
    metaData,
    getRows: async (count: number) => {
      connection.fetches.push(count);
      const from = at;
      at += count;
      fetching = true;
      try {
        await connection.roundTrip(async () => table.onFetch?.(from, count, connection));
      } finally {
        fetching = false;
      }
      const rows = table.rows.slice(from, from + count);
      return outFormat === OUT_FORMAT_ARRAY ? rows.map((row) => [...row]) : keyed(metaData, rows);
    },
    close: async () => {
      // As the driver answers it, whose cursor then stays open.
      if (fetching) throw new Error("NJS-017: concurrent operations on ResultSet are not allowed");
      connection.events.push("resultSet.close");
    },
  };
}

const keyed = (metaData: Record<string, unknown>[], rows: FakeTable["rows"]) =>
  rows.map((row) => Object.fromEntries(metaData.map((column, index) => [column.name, row[index]])));

const PRINCIPAL_CHECK = new Set<string>(Object.values(AGENT_PRINCIPAL_STATEMENTS));

/** A connection, from a pool or standalone: its statements, its commits, rollbacks, breaks and closes. */
export class FakeConnection {
  readonly events: string[] = [];
  /** The rows each fetch of a result set asked for. */
  readonly fetches: number[] = [];
  callTimeout = 0;
  /** Where it is: used, on its way back to its pool, there, or closed by the end of its pool. */
  place: "used" | "going back" | "back" | "ended" = "used";
  private breakHeld: (() => void) | undefined;
  /** Whether a break the server has not told of waits for the next round trip. */
  private leftOver = false;

  constructor(
    readonly origin: "pool" | "standalone",
    private readonly pool?: FakePool,
  ) {}

  async execute(sql: string, binds: unknown = [], options: Record<string, unknown> = {}): Promise<unknown> {
    fake.sent.push({ sql, binds, options, connection: this });
    await this.roundTrip();
    if (sql === AGENT_PRINCIPAL_STATEMENTS.readOnly) {
      return { rows: [{ USERNAME: "AGENT", READ_ONLY: fake.readOnly }], metaData: [] };
    }
    if (PRINCIPAL_CHECK.has(sql) || sql === "SET TRANSACTION READ ONLY") return { rows: [], metaData: [] };
    const answer = fake.answer(sql);
    if (answer === "hold") {
      const held = this.hold();
      releaseHeld(sql);
      return held;
    }
    if ("fails" in answer) throw answer.fails;
    if ("implicit" in answer) return { implicitResults: answer.implicit.map((table) => resultSetOf(this, table)) };
    if ("rowsAffected" in answer) return { rowsAffected: answer.rowsAffected };
    const metaData = metaDataOf(answer.table);
    if (options.resultSet !== true) return { rows: keyed(metaData, answer.table.rows), metaData };
    return { metaData, resultSet: resultSetOf(this, answer.table, options.outFormat) };
  }

  /** Settles only with a break: the call that waits for this fails as the server ends it. */
  hold(): Promise<never> {
    return new Promise((_resolve, reject) => {
      this.breakHeld = () => {
        this.breakHeld = undefined;
        reject(cancelled());
      };
    });
  }

  /** What reaches the server: it fails where a break waited for it. */
  async roundTrip(work?: () => Promise<void>): Promise<void> {
    if (this.leftOver) {
      this.leftOver = false;
      throw cancelled();
    }
    await work?.();
  }

  async break(): Promise<void> {
    this.events.push("break");
    // What a break ends fails a round trip later, and never where the pool closed the connection first.
    await new Promise((resolve) => setImmediate(resolve));
    if (this.place === "ended") return;
    if (this.breakHeld === undefined) this.leftOver = true;
    else this.breakHeld();
  }

  async ping(): Promise<void> {
    // It takes a turn, so what does not wait for it is seen before it.
    await new Promise((resolve) => setImmediate(resolve));
    this.events.push("ping");
    await this.roundTrip();
  }

  async commit(): Promise<void> {
    this.events.push("commit");
    await this.roundTrip();
  }

  async rollback(): Promise<void> {
    this.events.push("rollback");
    await this.roundTrip();
  }

  async close(): Promise<void> {
    this.events.push("close");
    if (this.pool === undefined) return;
    this.pool.goesBack();
    this.place = "going back";
    await new Promise((resolve) => setImmediate(resolve));
    this.place = "back";
  }

  /** The end of its pool, after which node-oracledb never settles a call that was under way. */
  end(): void {
    this.events.push("end");
    this.place = "ended";
  }
}

/** The pool `oracledb.createPool(attributes)` builds: its counts, its connections and its close drain times. */
export class FakePool {
  connectionsOpen = 4;
  connectionsInUse = 1;
  readonly connections: FakeConnection[] = [];
  readonly closes: unknown[] = [];
  private ending = false;
  /** Whether a connection went back while the pool ended, after which node-oracledb never settles that end. */
  private isStuck = false;

  constructor(private readonly connectString: unknown) {}

  goesBack(): void {
    if (this.ending) this.isStuck = true;
  }

  async getConnection(): Promise<FakeConnection> {
    if (typeof this.connectString === "string" && fake.unknownServices.has(this.connectString)) {
      throw Object.assign(new Error("NJS-518: cannot connect to Oracle Database. Service is not registered"), {
        code: "NJS-518",
      });
    }
    const connection = new FakeConnection("pool", this);
    this.connections.push(connection);
    return connection;
  }

  async close(drainTime: unknown): Promise<void> {
    this.closes.push(drainTime);
    this.ending = true;
    this.isStuck = this.connections.some(({ place }) => place === "going back");
    for (const connection of this.connections) if (connection.place === "used") connection.end();
    await new Promise((resolve) => setImmediate(resolve));
    if (this.isStuck) await new Promise(() => {});
  }
}

/** The driver's sparse VECTOR value, which the session tells apart by `instanceof`; no test answers one. */
class SparseVector {
  constructor(
    readonly numDimensions: number,
    readonly indices: Uint32Array,
    readonly values: Float64Array,
  ) {}
}

/** A type identity of the driver, compared by reference only. */
function dbType(num: number, name: string) {
  return Object.freeze({ num, name });
}

/** The type identities of the fake driver, which a test's columns name. */
export const DB_TYPE = {
  VARCHAR: dbType(1, "DB_TYPE_VARCHAR"),
  RAW: dbType(23, "DB_TYPE_RAW"),
  LONG: dbType(2024, "DB_TYPE_LONG"),
  JSON: dbType(2027, "DB_TYPE_JSON"),
  NUMBER: dbType(2010, "DB_TYPE_NUMBER"),
  BINARY_FLOAT: dbType(2007, "DB_TYPE_BINARY_FLOAT"),
  BINARY_DOUBLE: dbType(2008, "DB_TYPE_BINARY_DOUBLE"),
  BOOLEAN: dbType(2022, "DB_TYPE_BOOLEAN"),
  ROWID: dbType(2005, "DB_TYPE_ROWID"),
  UROWID: dbType(2030, "DB_TYPE_UROWID"),
  CLOB: dbType(112, "DB_TYPE_CLOB"),
  NCLOB: dbType(1112, "DB_TYPE_NCLOB"),
  BLOB: dbType(113, "DB_TYPE_BLOB"),
  INTERVAL_YM: dbType(2016, "DB_TYPE_INTERVAL_YM"),
  INTERVAL_DS: dbType(2015, "DB_TYPE_INTERVAL_DS"),
  DATE: dbType(2011, "DB_TYPE_DATE"),
  TIMESTAMP: dbType(2012, "DB_TYPE_TIMESTAMP"),
  TIMESTAMP_TZ: dbType(2013, "DB_TYPE_TIMESTAMP_TZ"),
  TIMESTAMP_LTZ: dbType(2014, "DB_TYPE_TIMESTAMP_LTZ"),
  BFILE: dbType(2020, "DB_TYPE_BFILE"),
  CURSOR: dbType(2021, "DB_TYPE_CURSOR"),
  OBJECT: dbType(2023, "DB_TYPE_OBJECT"),
  VECTOR: dbType(2033, "DB_TYPE_VECTOR"),
};

mock.module("oracledb", () => ({
  default: {
    OUT_FORMAT_OBJECT: 4002,
    OUT_FORMAT_ARRAY,
    STRING: 2001,
    BUFFER: 2005,
    ...Object.fromEntries(Object.entries(DB_TYPE).map(([name, type]) => [`DB_TYPE_${name}`, type])),
    SparseVector,
    createPool: async (attributes: Record<string, unknown>) => {
      fake.poolAttributes.push(attributes);
      const pool = new FakePool(attributes.connectString);
      fake.pools.push(pool);
      return pool;
    },
    getConnection: async () => {
      const connection = new FakeConnection("standalone");
      fake.standalone.push(connection);
      return connection;
    },
  },
}));

export const EDITOR: OpenPolicy = {
  readOnly: false,
  sendsStatements: true,
  allowExternalFileAccess: false,
  refuseWrites: false,
  managed: false,
  literalSeedFile: false,
};

/** The agent read-only profile's statement session: read-only and sent statements. */
export const AGENT_STATEMENTS: OpenPolicy = { ...EDITOR, readOnly: true, sendsStatements: true };

export function callContext(deadlineMs = 60_000): CallContext {
  return {
    deadline: Date.now() + deadlineMs,
    signal: AbortSignal.timeout(deadlineMs),
    // The environment the manifest declares, none of it set: Thin mode.
    env: envReader(manifest.runtime.env as readonly EnvDeclaration[], () => undefined),
  };
}

/** The open context of a connection to `ora.example.test`'s `FREEPDB1` service, the opening's members beside it. */
export function openContext(
  policy: OpenPolicy = EDITOR,
  connection: ConnectionFieldValues = {},
  overrides: Partial<OpenContext> = {},
): OpenContext {
  return {
    ...callContext(),
    engine: "oracle",
    connectionId: "oracle-served",
    connection: { host: "ora.example.test", serviceName: "FREEPDB1", user: "studio", ...connection },
    egress: { blocksPrivateHosts: false, source: "default" },
    trust: { certificates: [] },
    policy,
    ...overrides,
  };
}

/** The served record over the package's own implementation and function table. */
export function served(): ProviderImpl<ServedHandle> {
  return serve(defineProvider(manifest, oracleProviderImpl(), ORACLE_FUNCTIONS));
}

/** A served session opened with `policy`. */
export async function opened(policy: OpenPolicy = EDITOR) {
  const provider = served();
  const answer = await provider.open(openContext(policy));
  return { provider, handle: answer.handle, answer };
}

/** Each result of an execute answer: its columns, its rows keyed by column and its row count. */
export async function resultsOf(answer: ExecuteAnswer) {
  return Promise.all(
    answer.results.map(async (result) => {
      const fields = result.columns.map((column) => column.name);
      const batch = await result.next({ maxRows: 100_000, maxBytes: 64 * 1024 * 1024, measure: encodedRowBytes });
      return {
        columns: result.columns,
        rows: batch.rows.map((row) => Object.fromEntries(fields.map((name, i) => [name, row[i]]))),
        rowCount: result.rowCount,
      };
    }),
  );
}

/** What a call rejected with. */
export async function rejection(promise: Promise<unknown> | undefined): Promise<unknown> {
  if (promise === undefined) throw new Error("the call is not served");
  return promise.then(
    (answer) => {
      throw new Error(`expected a refusal, got ${JSON.stringify(answer)}`);
    },
    (error: unknown) => error,
  );
}

/** The kind, the message, the deny code and the outcome of a refusal, as the host reads them: the record's own property alone. */
export function refusalOf(error: unknown): {
  readonly kind: unknown;
  readonly message: string;
  readonly reasonCode: unknown;
  readonly outcome: unknown;
} {
  if (!(error instanceof Error)) throw new Error(`expected an Error, got ${String(error)}`);
  const record = Object.getOwnPropertyDescriptor(error, PROVIDER_ERROR_KEY)?.value as
    { readonly kind?: unknown; readonly reasonCode?: unknown; readonly outcome?: unknown } | undefined;
  return { kind: record?.kind, message: error.message, reasonCode: record?.reasonCode, outcome: record?.outcome };
}

/** The statements sent that are not the agent user's check or its READ ONLY transaction. */
export function statementsSent(): SentStatement[] {
  return fake.sent.filter((sent) => !PRINCIPAL_CHECK.has(sent.sql) && sent.sql !== "SET TRANSACTION READ ONLY");
}
