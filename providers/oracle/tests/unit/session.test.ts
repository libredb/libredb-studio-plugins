/**
 * The session reads what the legacy provider's base classes gave it from the open's context (src/session.ts): the
 * connection's fields, the TLS mode, the SSH tunnel's far end, the pool settings and the agent read-only profile, and it
 * pages a statement under the grammar it is handed. What the legacy provider logged or timed is gone: no log line, no
 * transaction timer, and a rollback the record's close runs raises its failure.
 *
 * `oracledb.createPool` is replaced for the whole file by a recording stand-in (one file per process, tests/run-tests.ts),
 * so no socket is opened: each case hands it the pool it answers with.
 *
 * A transaction this session opens has no timeout of its own, so Studio's transaction ownership releases a session
 * whose owner left it open.
 *
 * Oracle readings the SDK's grammar type and span reader were shaped by, moved here from their comments. A PL/SQL unit
 * (an anonymous block, or a stored unit with a procedural body) needs the `;` after its closing `END`: without it
 * Oracle refuses the unit with `PLS-00103` ("end-of-file"), which is why the manifest's script blocks are `pl-sql`. On
 * the E2E pass of 2026-10-03/04 (#1312), before the script grammar existed, a procedure cut at its inner `;` was stored
 * INVALID while the multi-statement route reported its first fragment `success`. `/` is SQL*Plus's "run the buffer"
 * line. In the alternate quoting form Oracle refuses a whitespace delimiter, and its lexer reads a name greedily, so
 * `freq'x'` is a name followed by an ordinary string; node-oracledb's tokenizer has no such check and parses a q-string
 * at any `'` that a `q` or `Q` precedes. A routine's call spec needs its terminating `;` as well: measured on 26ai Free
 * 23.26.3, a Java call spec sent without it is stored INVALID with `PLS-00103`. SQL*Plus allows `OR`, `REPLACE`,
 * `EDITIONABLE`, `NONEDITIONABLE` and `EDITIONING` between `CREATE` and the kind of unit being created.
 */
import { afterAll, afterEach, describe, expect, spyOn, test } from "bun:test";
import { randomUUID } from "node:crypto";
import type { OpenContext } from "@libredb/provider-sdk/calls";
import oracledb from "oracledb";
import {
  ConnectionError,
  DatabaseConfigError,
  type OracleError,
  QueryError,
  RefusedBeforeSendError,
} from "../../src/errors";
import { ORACLE_OBJECT_MODEL, OracleSession } from "../../src/session";
import { ORACLE_TEST_GRAMMAR } from "../helpers/grammar";
import { openContext } from "../helpers/open-context";

const DB_HOST = "db.example.test";

/** One connection of the stand-in pool: every statement it is sent, and how its rollback and close answer. */
interface FakeConnection {
  readonly sent: string[];
  rollback(): Promise<void>;
  commit(): Promise<void>;
  close(): Promise<void>;
  closed: number;
  /** The server's version as node-oracledb states it, `2326040000` for 23.26.4. */
  readonly oracleServerVersion: number;
  execute(sql: string): Promise<{ rows?: Record<string, unknown>[]; metaData?: { name: string }[] }>;
}

/** A connection whose statements answer the rows `answer` gives for their text, or fail with what it throws. */
function fakeConnection(
  overrides: Partial<Pick<FakeConnection, "rollback" | "oracleServerVersion">> = {},
  answer: (sql: string) => Record<string, unknown>[] = () => [{ ONE: 1 }],
): FakeConnection {
  const connection: FakeConnection = {
    sent: [],
    closed: 0,
    oracleServerVersion: 2_326_040_000,
    rollback: async () => {},
    commit: async () => {},
    close: async () => {
      connection.closed += 1;
    },
    execute: async (sql) => {
      connection.sent.push(sql);
      const rows = answer(sql);
      return { rows, metaData: Object.keys(rows[0] ?? {}).map((name) => ({ name })) };
    },
    ...overrides,
  };
  return connection;
}

/** A stand-in pool handing out `connection`, its close calls recorded. */
function fakePool(connection: FakeConnection, getConnection?: () => Promise<FakeConnection>) {
  const closes: unknown[] = [];
  return {
    closes,
    pool: {
      getConnection: getConnection ?? (async () => connection),
      close: async (drainTime: unknown) => {
        closes.push(drainTime);
      },
      connectionsOpen: 0,
      connectionsInUse: 0,
    },
  };
}

/** The attributes of every pool the session asked the driver for. */
const poolAttributes: oracledb.PoolAttributes[] = [];
let nextPool: unknown;
/** The pools the driver answers with before `nextPool`, in order, for a session that dials more than once. */
const queuedPools: unknown[] = [];
const createPool = spyOn(oracledb, "createPool").mockImplementation((async (attributes: oracledb.PoolAttributes) => {
  poolAttributes.push(attributes);
  return queuedPools.shift() ?? nextPool;
}) as unknown as typeof oracledb.createPool);

afterEach(() => {
  poolAttributes.length = 0;
  queuedPools.length = 0;
});

afterAll(() => {
  createPool.mockRestore();
});

function session(connection: OpenContext["connection"], overrides: Partial<Omit<OpenContext, "connection">> = {}) {
  return new OracleSession(openContext(connection, overrides), ORACLE_TEST_GRAMMAR);
}

describe("the session's construction", () => {
  test("a connection that names neither a host nor a connection string is refused in the legacy provider's words", () => {
    expect(() => session({ serviceName: "FREEPDB1" })).toThrow(new DatabaseConfigError("Host is required for Oracle"));
  });

  test("a connection string alone is accepted", () => {
    expect(() => session({ connectionString: "localhost:1521/ORCL" })).not.toThrow();
  });

  test("a call before connect is refused in the legacy base provider's words", async () => {
    await expect(session({ host: DB_HOST }).listContainers()).rejects.toThrow(
      "Provider is not connected. Call connect() first.",
    );
  });

  test("the object model is the legacy provider's one schema level and nine kinds", () => {
    expect(ORACLE_OBJECT_MODEL.containerLevels).toEqual([{ id: "schema", label: "Schema", labelPlural: "Schemas" }]);
    expect(ORACLE_OBJECT_MODEL.containerPathShapes).toBe("exact");
    expect(ORACLE_OBJECT_MODEL.objectKinds.map((kind) => kind.id)).toEqual([
      "table",
      "view",
      "materialized_view",
      "synonym",
      "sequence",
      "package",
      "procedure",
      "function",
      "trigger",
    ]);
  });
});

describe("the connect", () => {
  test("hands the driver the connect string, the credential, the TLS attributes and the open's pool settings", async () => {
    const password = randomUUID();
    const connection = fakeConnection();
    nextPool = fakePool(connection).pool;
    const opened = session(
      { host: DB_HOST, port: 1522, user: "reader", password, serviceName: "FREEPDB1" },
      { tls: { mode: "verify-full" }, pool: { min: 1, max: 3, idleTimeout: 9_000, acquireTimeout: 5_000 } },
    );

    await opened.connect();

    expect(poolAttributes).toEqual([
      {
        user: "reader",
        password,
        connectString: `tcps://${DB_HOST}:1522/FREEPDB1`,
        sslServerDNMatch: true,
        poolMin: 1,
        poolMax: 3,
        poolTimeout: 9,
      },
    ]);
    // The test borrow is handed back at once.
    expect(connection.closed).toBe(1);
    await opened.disconnect();
  });

  test("through an SSH tunnel, verify-full is refused before the driver is asked for a pool", async () => {
    const opened = session(
      { host: "127.0.0.1", port: 40_001 },
      { tunnelFarEnd: { host: "db.far.example.test", port: 1521 }, tls: { mode: "verify-full" } },
    );

    await expect(opened.connect()).rejects.toBeInstanceOf(DatabaseConfigError);
    expect(poolAttributes).toEqual([]);
  });

  test("a failed test borrow closes the pool it just created and answers the legacy sentence", async () => {
    const connection = fakeConnection();
    const { pool, closes } = fakePool(connection, async () => {
      throw new Error("NJS-503: connection to host 127.0.0.1 port 1521 could not be established");
    });
    nextPool = pool;
    const opened = session({ host: DB_HOST });

    const failure = await opened.connect().catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(ConnectionError);
    expect((failure as Error).message).toBe(
      "Failed to connect to Oracle: NJS-503: connection to host 127.0.0.1 port 1521 could not be established",
    );
    expect(closes).toEqual([0]);
  });
});

describe("a statement's page, read under the grammar the session is handed", () => {
  const opened = session({ host: DB_HOST });

  test("page one is FETCH FIRST, a later page OFFSET and FETCH NEXT", () => {
    expect(opened.prepareQuery("SELECT * FROM t", { limit: 50 })).toEqual({
      query: "SELECT * FROM t FETCH FIRST 50 ROWS ONLY",
      wasLimited: true,
      limit: 50,
      offset: 0,
    });
    expect(opened.prepareQuery("SELECT * FROM t", { limit: 50, offset: 100 })).toEqual({
      query: "SELECT * FROM t OFFSET 100 ROWS FETCH NEXT 50 ROWS ONLY",
      wasLimited: true,
      limit: 50,
      offset: 100,
    });
  });

  test("the clause goes before a trailing line comment, and `#` in a name opens no comment (#280, #292)", () => {
    expect(opened.prepareQuery("SELECT ID# FROM t -- note", { limit: 10 }).query).toBe(
      "SELECT ID# FROM t FETCH FIRST 10 ROWS ONLY -- note",
    );
  });

  test("a statement that bounds itself, or is no SELECT, is sent as written", () => {
    expect(opened.prepareQuery("SELECT * FROM t FETCH FIRST 5 ROWS ONLY", { limit: 50 }).wasLimited).toBe(false);
    expect(opened.prepareQuery("DELETE FROM t", { limit: 50 })).toEqual({
      query: "DELETE FROM t",
      wasLimited: false,
      limit: 50,
      offset: 0,
    });
  });

  test("a row bound that is not a non-negative integer is refused", () => {
    expect(() => opened.prepareQuery("SELECT * FROM t", { limit: -1 })).toThrow(QueryError);
  });
});

describe("what the legacy provider logged or timed", () => {
  test("a session arms no timer at BEGIN, and the rollback the record's close runs raises its failure", async () => {
    const connection = fakeConnection({
      rollback: async () => {
        throw new Error("ORA-03113: end-of-file on communication channel");
      },
    });
    nextPool = fakePool(connection).pool;
    const opened = session({ host: DB_HOST });
    await opened.connect();
    const timers = spyOn(globalThis, "setTimeout");

    await opened.beginTransaction();
    expect(timers).not.toHaveBeenCalled();
    timers.mockRestore();

    const failure = await opened.expireTransaction().catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toContain("ORA-03113");
    // The held connection is released all the same, and the session holds no transaction.
    expect(connection.closed).toBe(2);
    expect(opened.isInTransaction()).toBe(false);
    await opened.disconnect();
  });

  test("a break the driver refuses answers false, and nothing is logged", async () => {
    let reached!: () => void;
    const sent = new Promise<void>((resolve) => {
      reached = resolve;
    });
    let answer!: (result: { rows: Record<string, unknown>[] }) => void;
    const connection = Object.assign(fakeConnection(), {
      execute: () =>
        new Promise<{ rows: Record<string, unknown>[] }>((resolve) => {
          answer = resolve;
          reached();
        }),
      break: async () => {
        throw new Error("NJS-500: connection to the Oracle Database was broken");
      },
    });
    nextPool = fakePool(connection).pool;
    const opened = session({ host: DB_HOST, serviceName: "FREEPDB1" });
    await opened.connect();
    const errors = spyOn(console, "error");

    const running = opened.query("SELECT * FROM t", [], "run-1");
    await sent;
    expect(await opened.cancelQuery("run-1")).toBe(false);
    answer({ rows: [] });
    await running;

    expect(errors).not.toHaveBeenCalled();
    errors.mockRestore();
    expect(await opened.cancelQuery("not-running")).toBe(false);
    await opened.disconnect();
  });

  test("outside the agent read-only profile, a read-only statement is refused", async () => {
    nextPool = fakePool(fakeConnection()).pool;
    const opened = session({ host: DB_HOST });
    await opened.connect();

    await expect(
      opened.queryReadOnly("SELECT 1 FROM DUAL", {
        maxResultRows: 10,
        maxResultBytes: 1_000,
        statementTimeoutMs: 1_000,
      }),
    ).rejects.toThrow("Read-only execution requires a provider opened under the agent read-only profile");
    await opened.disconnect();
  });
});

describe("a connection that names no database", () => {
  const LISTENER = `${DB_HOST}:1521`;
  const NO_SERVICE_TO_OPEN =
    "The Oracle listener knows no service ORCL and has no default service; write the service name of a database in Database Name";
  const LOCAL_USER_HINT =
    "The connection names no database: a user of one pluggable database signs in only with that database's service name in Database Name";

  /** A driver failure as node-oracledb raises it: its text, with the code fields it carries. */
  const driverError = (message: string, fields: { code?: string; errorNum?: number }) =>
    Object.assign(new Error(message), fields);
  const unknownService = (code = "NJS-518") =>
    driverError(`${code}: cannot connect to Oracle Database. Service "ORCL" is not registered`, { code });
  const noServiceGiven = (code = "NJS-511") =>
    driverError(`${code}: connection to listener was refused. Similar to ORA-12504`, { code });

  /** What a session reads of the database it reached. */
  const reached = (CON_ID: string, SERVICE: string) => (sql: string) =>
    sql.includes("SERVICE_NAME") ? [{ CON_ID, SERVICE }] : [{ ONE: 1 }];

  /** The pools the driver answers with in turn, each handing out the connection or failing its first borrow. */
  const dials = (...answers: (FakeConnection | Error)[]) => {
    const pools = answers.map((answer) =>
      answer instanceof Error
        ? fakePool(fakeConnection(), async () => {
            throw answer;
          })
        : fakePool(answer),
    );
    queuedPools.push(...pools.map(({ pool }) => pool));
    return pools;
  };
  const dialled = () => poolAttributes.map(({ connectString }) => connectString);
  const refusal = async (run: Promise<unknown>): Promise<OracleError> =>
    run.then(
      () => {
        throw new Error("expected a refusal");
      },
      (error: OracleError) => error,
    );

  test("dials ORCL, and the listener's default service only where the listener does not know ORCL", async () => {
    for (const code of ["NJS-518", "ORA-12514"]) {
      poolAttributes.length = 0;
      const connection = fakeConnection({}, reached("1", "free"));
      const [first] = dials(unknownService(code), connection);
      const opened = session({ host: DB_HOST });

      await opened.connect();

      expect(dialled()).toEqual([`${LISTENER}/ORCL`, LISTENER]);
      expect(first?.closes).toEqual([0]);
      expect(connection.closed).toBe(1);
      await opened.disconnect();
    }

    poolAttributes.length = 0;
    dials(fakeConnection({}, reached("3", "ORCL")));
    const known = session({ host: DB_HOST });
    await known.connect();
    expect(dialled()).toEqual([`${LISTENER}/ORCL`]);
    await known.disconnect();
  });

  test("a service the connection names is dialled once, known or not", async () => {
    for (const named of [{ database: "GONE" }, { serviceName: "GONE" }, { connectionString: `${LISTENER}/GONE` }]) {
      poolAttributes.length = 0;
      dials(unknownService());
      const failure = await refusal(session({ host: DB_HOST, ...named }).connect());

      expect(failure).toBeInstanceOf(ConnectionError);
      expect(dialled()).toEqual([`${LISTENER}/GONE`]);
    }
  });

  test("any other failure of ORCL is not dialled again", async () => {
    dials(driverError("NJS-503: connection could not be established", { code: "NJS-503" }));

    expect((await refusal(session({ host: DB_HOST }).connect())).message).toBe(
      "Failed to connect to Oracle: NJS-503: connection could not be established",
    );
    expect(dialled()).toEqual([`${LISTENER}/ORCL`]);
  });

  test("says which service to write where the listener has no default either", async () => {
    for (const second of [noServiceGiven(), noServiceGiven("ORA-12504"), unknownService()]) {
      const pools = dials(unknownService(), second);
      const failure = await refusal(session({ host: DB_HOST }).connect());

      expect(failure).toBeInstanceOf(DatabaseConfigError);
      expect(failure.message).toBe(NO_SERVICE_TO_OPEN);
      expect(pools.map(({ closes }) => closes)).toEqual([[0], [0]]);
    }
    // Another failure of the second dial is the driver's own, a listener's refusal for another reason included.
    for (const [code, text] of [
      ["NJS-503", "NJS-503: gone"],
      ["NJS-511", "NJS-511: connection to listener was refused. Similar to ORA-12516"],
    ] as const) {
      dials(unknownService(), driverError(text, { code }));
      expect((await refusal(session({ host: DB_HOST }).connect())).message).toBe(
        `Failed to connect to Oracle: ${text}`,
      );
    }
  });

  test("a refused sign-in says where a user of one pluggable database signs in", async () => {
    const refused = driverError("ORA-01017: invalid credential or not authorized", {
      code: "ORA-01017",
      errorNum: 1017,
    });

    dials(unknownService(), refused);
    expect((await refusal(session({ host: DB_HOST }).connect())).message).toBe(
      `Failed to connect to Oracle: ${refused.message}\n${LOCAL_USER_HINT}`,
    );
    dials(refused);
    expect((await refusal(session({ host: DB_HOST, database: "FREEPDB1" }).connect())).message).toBe(
      `Failed to connect to Oracle: ${refused.message}`,
    );
  });

  test("a session that cannot read what it reached closes its pool and is not opened", async () => {
    const connection = fakeConnection({}, () => {
      throw driverError("ORA-03113: end-of-file on communication channel", { code: "ORA-03113", errorNum: 3113 });
    });
    const [pool] = dials(connection);
    const opened = session({ host: DB_HOST });

    expect((await refusal(opened.connect())).message).toContain("ORA-03113");
    expect(connection.closed).toBe(1);
    expect(pool?.closes).toEqual([0]);
    await expect(opened.query("SELECT 1 FROM DUAL")).rejects.toThrow("Provider is not connected");
  });

  test("a session whose connect failed dials again when it is connected again", async () => {
    dials(driverError("NJS-503: gone", { code: "NJS-503" }), fakeConnection({}, reached("3", "ORCL")));
    const opened = session({ host: DB_HOST });

    await refusal(opened.connect());
    await opened.connect();

    expect(dialled()).toEqual([`${LISTENER}/ORCL`, `${LISTENER}/ORCL`]);
    await opened.query("SELECT 1 FROM DUAL");
    await opened.disconnect();
  });

  test("a server is asked for its container from 12.1 on", async () => {
    for (const [oracleServerVersion, asked] of [
      [1_102_000_400, false],
      [1_200_999_999, false],
      [1_201_000_000, true],
    ] as const) {
      const connection = fakeConnection({ oracleServerVersion }, reached("0", "ORCL"));
      dials(connection);
      const opened = session({ host: DB_HOST });

      await opened.connect();

      expect(connection.sent).toHaveLength(1);
      expect(connection.sent[0]?.includes("'CON_ID'")).toBe(asked);
      await opened.disconnect();
    }
  });

  test("a server session on a connection that names a database, a service or a connection string is refused", () => {
    for (const named of [
      { database: "FREEPDB1" },
      { serviceName: "FREEPDB1" },
      { connectionString: `${LISTENER}/FREEPDB1` },
    ]) {
      expect(() => session({ host: DB_HOST, ...named }, { serverLevel: true })).toThrow(
        new DatabaseConfigError(
          "Studio opened a server session on an Oracle connection that names a database, a service or a connection string, and opens one only on a connection that names none",
        ),
      );
    }
    for (const blank of ["", " ", "\t"]) {
      expect(() =>
        session({ host: DB_HOST, database: blank, serviceName: blank }, { serverLevel: true }),
      ).not.toThrow();
    }
  });

  const MAY_NOT_LIST =
    "This Oracle user may not list the pluggable databases of the server. In the root, as SYS, grant it SELECT ON SYS.V_$PDBS and set its CONTAINER_DATA = ALL FOR SYS.V_$PDBS CONTAINER = CURRENT, or write the service name of one database in Database Name";
  const NO_DATABASE_CHOSEN =
    "This Oracle connection names no database; choose a container to run this in, or write its service name in Database Name";
  const SERVER_SESSION_ONLY_LISTS =
    "This session lists the containers of an Oracle server and reads nothing else; choose a container first";

  /** A session opened over `connection`, on ORCL or, with `byDefault`, on the listener's default service. */
  const openedOn = async (
    connection: FakeConnection,
    overrides: Parameters<typeof session>[1] = {},
    byDefault = false,
  ) => {
    dials(...(byDefault ? [unknownService()] : []), connection);
    const opened = session({ host: DB_HOST }, overrides);
    await opened.connect();
    connection.sent.length = 0;
    return opened;
  };
  /** The connection of a root whose `V$PDBS` answers `pdbs`. */
  const rootListing = (pdbs: () => Record<string, unknown>[]) =>
    fakeConnection({}, (sql) => (sql.includes("V$PDBS") ? pdbs() : reached("1", "free")(sql)));
  const PDBS = [
    { NAME: "APP$SEED", OPEN_MODE: "READ WRITE" },
    { NAME: "FREEPDB1", OPEN_MODE: "READ WRITE" },
    { NAME: "PDB$SEED", OPEN_MODE: "READ ONLY" },
    { NAME: "ROPDB", OPEN_MODE: "READ ONLY" },
    { NAME: "SHUT", OPEN_MODE: "MOUNTED" },
  ];
  const listed = (...names: string[]) => names.map((name) => ({ path: [name], name, level: 0 }));

  test("lists the root and then each open pluggable database under the service that opens it", async () => {
    const connection = rootListing(() => PDBS.map((row) => ({ ...row, DOMAIN: null })));
    const opened = await openedOn(connection, { serverLevel: true }, true);

    expect(await opened.listContainers()).toEqual(listed("free", "FREEPDB1", "ROPDB"));
    expect(await opened.listContainers([])).toEqual(listed("free", "FREEPDB1", "ROPDB"));
    // The connect's borrow and one for each listing, all handed back.
    expect(connection.closed).toBe(3);
    await opened.disconnect();
  });

  test("a root reached as ORCL is listed as ORCL", async () => {
    const opened = await openedOn(
      rootListing(() => PDBS.map((row) => ({ ...row, DOMAIN: null }))),
      { serverLevel: true },
    );

    expect(await opened.listContainers()).toEqual(listed("ORCL", "FREEPDB1", "ROPDB"));
    await opened.disconnect();
  });

  test("writes the root's domain after each name", async () => {
    const connection = rootListing(() => PDBS.map((row) => ({ ...row, DOMAIN: "example.com" })));
    const opened = await openedOn(connection, { serverLevel: true }, true);

    expect(await opened.listContainers()).toEqual(listed("free", "FREEPDB1.example.com", "ROPDB.example.com"));
    await opened.disconnect();
  });

  test("a user who may not list is refused, never answered an empty list", async () => {
    const answers: (() => Record<string, unknown>[])[] = [
      () => [],
      () => {
        throw driverError("ORA-00942: table or view does not exist", { code: "ORA-00942", errorNum: 942 });
      },
    ];
    for (const answer of answers) {
      const opened = await openedOn(rootListing(answer), { serverLevel: true });

      const refused = await refusal(opened.listContainers());

      expect(refused.message).toBe(MAY_NOT_LIST);
      expect(refused.kind).toBe("permission");
      await opened.disconnect();
    }
  });

  test("another failure of the read answers in the server's words", async () => {
    const connection = rootListing(() => {
      throw driverError("ORA-01013: user requested cancel", { code: "ORA-01013", errorNum: 1013 });
    });
    const opened = await openedOn(connection, { serverLevel: true });

    const failure = await refusal(opened.listContainers());
    expect(failure.message).toBe("ORA-01013: user requested cancel");
    expect(failure.kind).toBe("database");
    await opened.disconnect();
  });

  test("a list that gets no connection to the server is a connection failure", async () => {
    const connection = rootListing(() => PDBS);
    const lost =
      "NJS-503: connection to host 127.0.0.1 port 1521 could not be established. Error: connect ECONNREFUSED 127.0.0.1:1521";
    let gone = false;
    queuedPools.push(
      fakePool(connection, async () => {
        if (gone) throw driverError(lost, { code: "NJS-503" });
        return connection;
      }).pool,
    );
    const opened = session({ host: DB_HOST }, { serverLevel: true });
    await opened.connect();
    gone = true;

    const failure = await refusal(opened.listContainers());
    expect(failure.message).toBe(`Failed to connect to oracle database: ${lost}`);
    expect(failure.kind).toBe("connection");
    await opened.disconnect();
  });

  test("outside the root the list is the one database it reached", async () => {
    for (const containerId of ["0", "3"]) {
      for (const byDefault of [false, true]) {
        const connection = fakeConnection({}, reached(containerId, "sales.example.com"));
        const opened = await openedOn(connection, { serverLevel: true }, byDefault);

        expect(await opened.listContainers()).toEqual(listed(byDefault ? "sales.example.com" : "ORCL"));
        expect(connection.sent).toEqual([]);
        await opened.disconnect();
      }
    }
  });

  /** The calls that act on a database, each of which a session on no chosen database refuses. */
  const acts = (opened: OracleSession): (() => Promise<unknown>)[] => [
    () => opened.query("SELECT 1 FROM DUAL"),
    () =>
      opened.queryReadOnly("SELECT 1 FROM DUAL", { maxResultRows: 1, maxResultBytes: 100, statementTimeoutMs: 1_000 }),
    () => opened.beginTransaction(),
    () => opened.runMaintenance("analyze"),
    () => opened.runMaintenance("optimize"),
  ];

  test("in the root, and in a database the listener's default service chose, a statement, a begin and maintenance are refused before anything is sent, and a kill is not", async () => {
    for (const [containerId, byDefault] of [
      ["1", false],
      ["1", true],
      ["3", true],
      ["0", true],
    ] as const) {
      const connection = fakeConnection({}, reached(containerId, "free"));
      const opened = await openedOn(connection, {}, byDefault);

      for (const act of acts(opened)) {
        const refused = await refusal(act());
        expect(refused).toBeInstanceOf(RefusedBeforeSendError);
        expect(refused.message).toBe(NO_DATABASE_CHOSEN);
      }
      expect(connection.sent).toEqual([]);
      expect(opened.isInTransaction()).toBe(false);

      await opened.runMaintenance("kill", "1,2");
      expect(connection.sent).toEqual(["ALTER SYSTEM KILL SESSION '1,2'"]);
      await opened.disconnect();
    }
  });

  test("on ORCL outside the root they run, as on a connection that names its database", async () => {
    for (const containerId of ["0", "3"]) {
      const connection = fakeConnection({}, reached(containerId, "ORCL"));
      const opened = await openedOn(connection);

      await opened.query("SELECT 1 FROM DUAL");
      await opened.runMaintenance("analyze");
      await opened.beginTransaction();

      expect(connection.sent).toEqual(["SELECT 1 FROM DUAL", "BEGIN DBMS_STATS.GATHER_SCHEMA_STATS(USER); END;"]);
      expect(opened.isInTransaction()).toBe(true);
      await opened.rollbackTransaction();
      await opened.disconnect();
    }
  });

  test("a server session answers no other read of the tree", async () => {
    const connection = fakeConnection({}, reached("1", "free"));
    const opened = await openedOn(connection, { serverLevel: true });

    for (const read of [
      () => opened.listContainers(["FREEPDB1"]),
      () => opened.countObjects(["APP"]),
      () => opened.listObjects(["APP"], "table"),
      () => opened.describeObject(["APP", "T"], "table"),
      () => opened.describeObjects(["APP"], "table"),
      () => opened.readObjectSource(["APP", "V"], "view"),
    ]) {
      const refused = await refusal(read());
      expect(refused).toBeInstanceOf(DatabaseConfigError);
      expect(refused.message).toBe(SERVER_SESSION_ONLY_LISTS);
    }
    expect(connection.sent).toEqual([]);
    await opened.disconnect();
  });
});
