/**
 * The Bolt transport over a fake driver module (Neo4j provider spec 3.3, revisions SR13, SR16, SR21)
 *
 * `buildBoltClient` takes the driver module as a parameter, so these tests hand it a
 * fake that records every `driver(...)` call and serves scripted sessions. They pin
 * the fixed driver configuration, the READ session with `maxRows + 1` as its fetch
 * size, the row cut that never reads the summary, the cancel and timeout paths that
 * close the session, the error categories, and how a custom CA reaches the driver
 * (K2): as a 0600 file named by the PEM's sha256 under the temporary directory,
 * because 6.3.2 reads `trustedCertificates` as file paths.
 */
import { heapStats } from "bun:jsc";
import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { getEventListeners } from "node:events";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import neo4j from "neo4j-driver-lite";
import { encodedRowBytes } from "@libredb/provider-sdk/calls";
import {
  COLLECTED_MAX_BYTES,
  GraphClientError,
  type GraphRunOptions,
  type ResultTooLargeError,
} from "../../src/client";
import {
  type BoltDriverModule,
  type BoltRecord,
  buildBoltClient,
  caDirectoryIsPrivate,
  createBoltClient,
} from "../../src/bolt-client";
import { MAX_ROW_BYTES } from "../../src/record-scan";
import { MAX_CELL_JSON_BYTES, toJsonValue } from "../../src/record-values";
import { fakeResult } from "../helpers/fake-bolt";

interface Script {
  readonly keys?: readonly string[];
  readonly records?: readonly Record<string, unknown>[];
  readonly queryType?: string;
  /** Thrown by `session.run` itself. */
  readonly runError?: unknown;
  /** The result's failure after the records. */
  readonly iterateError?: unknown;
  /** The result never answers until the session closes, then fails with Terminated. */
  readonly hang?: boolean;
  readonly serverInfo?: {
    address?: string;
    agent?: string;
    protocolVersion?: { getMajor(): number; getMinor(): number };
  };
  readonly verifyError?: unknown;
  /** Thrown by `driver.session` itself. */
  readonly sessionError?: unknown;
  /** The rejection of `session.close`, after it has released a hanging result. */
  readonly closeError?: unknown;
}

function record(row: Record<string, unknown>): BoltRecord {
  const keys = Object.keys(row);
  return { get: (index: number) => row[keys[index]] };
}

const TERMINATED = new neo4j.Neo4jError("terminated", "Neo.ClientError.Transaction.Terminated", "25N05", "");

function fakeLib(script: Script = {}) {
  const calls = {
    driver: [] as unknown[][],
    sessions: [] as unknown[],
    runs: [] as unknown[][],
    closes: 0,
    driverCloses: 0,
    yielded: 0,
    completed: 0,
  };
  const lib: BoltDriverModule = {
    auth: { basic: (user, password) => ({ scheme: "basic", principal: user, credentials: password }) },
    session: { READ: "READ" },
    driver(...args) {
      calls.driver.push(args);
      const [, , driverConfig] = args;
      return {
        verifyConnectivity: async () => {
          if (script.verifyError !== undefined) throw script.verifyError;
        },
        getServerInfo: async () =>
          script.serverInfo ?? {
            address: "db:7687",
            agent: "Neo4j/5.26.0",
            protocolVersion: { getMajor: () => 5, getMinor: () => 8 },
          },
        close: async () => {
          calls.driverCloses++;
        },
        session(config) {
          calls.sessions.push(config);
          if (script.sessionError !== undefined) throw script.sessionError;
          let release: (() => void) | undefined;
          const closed = new Promise<void>((resolve) => {
            release = resolve;
          });
          return {
            close: async () => {
              calls.closes++;
              release?.();
              if (script.closeError !== undefined) throw script.closeError;
            },
            run(...args) {
              calls.runs.push(args);
              if (script.runError !== undefined) throw script.runError;
              const records = script.records ?? [];
              return fakeResult(
                driverConfig,
                {
                  keys: script.keys ?? Object.keys(records[0] ?? {}),
                  count: records.length,
                  record: (index) => record(records[index]),
                  queryType: script.queryType ?? "r",
                  ...(script.iterateError === undefined ? {} : { failure: script.iterateError }),
                  ...(script.hang ? { hang: TERMINATED } : {}),
                },
                calls,
                closed,
              );
            },
          };
        },
      };
    },
  };
  return { lib, calls };
}

const BASE = { uri: "bolt://db:7687", connectionTimeoutMs: 5000, userAgent: "libredb-studio/1.0" };
const RUN: GraphRunOptions = { timeoutMs: 30000, maxRows: 100 };

async function rejection(promise: Promise<unknown>): Promise<GraphClientError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(GraphClientError);
    return error as GraphClientError;
  }
  throw new Error("expected a GraphClientError");
}

describe("driver configuration", () => {
  test("the URI, basic auth and exactly the audited options", () => {
    const { lib, calls } = fakeLib();
    buildBoltClient({ ...BASE, user: "neo4j", password: "secret" }, lib);
    expect(calls.driver).toEqual([
      [
        "bolt://db:7687",
        { scheme: "basic", principal: "neo4j", credentials: "secret" },
        {
          telemetryDisabled: true,
          userAgent: "libredb-studio/1.0",
          connectionTimeout: 5000,
          connectionAcquisitionTimeout: 5000,
          maxConnectionPoolSize: 20,
          maxTransactionRetryTime: 0,
          disableAutoCommitRetries: true,
          disableLosslessIntegers: false,
          useBigInt: false,
          notificationFilter: { minimumSeverityLevel: "OFF" },
          createDechunker: expect.any(Function),
        },
      ],
    ]);
  });

  test("no user sends no auth token; a user without a password sends an empty one", () => {
    const none = fakeLib();
    buildBoltClient(BASE, none.lib);
    expect(none.calls.driver[0][1]).toBeUndefined();
    const empty = fakeLib();
    buildBoltClient({ ...BASE, user: "" }, empty.lib);
    expect(empty.calls.driver[0][1]).toBeUndefined();
    const nopass = fakeLib();
    buildBoltClient({ ...BASE, user: "reader" }, nopass.lib);
    expect(nopass.calls.driver[0][1]).toEqual({ scheme: "basic", principal: "reader", credentials: "" });
  });

  test("the self-signed and system-CA schemes pass through unchanged", () => {
    for (const uri of ["bolt+s://db:7687", "bolt+ssc://db:7687"]) {
      const { lib, calls } = fakeLib();
      buildBoltClient({ ...BASE, uri }, lib);
      expect(calls.driver[0][0]).toBe(uri);
      expect(calls.driver[0][2]).not.toHaveProperty("trust");
    }
  });

  test.each(["neo4j://db:7687", "neo4j+s://db:7687", "http://db:7474", "db:7687"])("%s is refused", (uri) => {
    const { lib, calls } = fakeLib();
    expect(() => buildBoltClient({ ...BASE, uri }, lib)).toThrow(GraphClientError);
    expect(calls.driver).toEqual([]);
  });

  test("createBoltClient builds a real driver lazily, opening no socket", async () => {
    const client = createBoltClient({ ...BASE, uri: "bolt://127.0.0.1:1" });
    await client.close();
  });
});

describe("caDirectoryIsPrivate", () => {
  const dir = (mode: number, uid = 1000, isDirectory = true) => ({ mode, uid, isDirectory: () => isDirectory });

  test("on POSIX: a directory of this user that no other user can write to", () => {
    expect(caDirectoryIsPrivate(dir(0o40700), 1000, "linux")).toBe(true);
    expect(caDirectoryIsPrivate(dir(0o40755), 1000, "darwin")).toBe(true);
    expect(caDirectoryIsPrivate(dir(0o40777), 1000, "linux")).toBe(false);
    expect(caDirectoryIsPrivate(dir(0o40720), 1000, "linux")).toBe(false);
    expect(caDirectoryIsPrivate(dir(0o40700, 0), 1000, "linux")).toBe(false);
    expect(caDirectoryIsPrivate(dir(0o100600, 1000, false), 1000, "linux")).toBe(false);
  });

  // Windows reports every directory as 0o40666 and has no process uid, so the mode bits say nothing there;
  // the per-user temp directory's ACL is the protection, and only the directory shape is checked.
  test("on Windows: any directory, whatever the mode bits say", () => {
    expect(caDirectoryIsPrivate(dir(0o40666, 0), undefined, "win32")).toBe(true);
    expect(caDirectoryIsPrivate(dir(0o100666, 0, false), undefined, "win32")).toBe(false);
  });
});

describe("custom CA (K2)", () => {
  const PEM = "-----BEGIN CERTIFICATE-----\nMIIBfake\n-----END CERTIFICATE-----\n";
  const digest = createHash("sha256").update(PEM).digest("hex");
  let root: string;
  // os.tmpdir() reads TMPDIR on POSIX and TEMP, then TMP, on Windows, so all three point at the test root.
  const TMP_VARIABLES = ["TMPDIR", "TEMP", "TMP"] as const;
  const previous = new Map<string, string | undefined>();
  const pointTmpAt = (dir: string) => {
    for (const name of TMP_VARIABLES) process.env[name] = dir;
  };
  const POSIX = process.platform !== "win32";

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "bolt-ca-test-"));
    for (const name of TMP_VARIABLES) previous.set(name, process.env[name]);
    pointTmpAt(root);
  });

  afterAll(() => {
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    rmSync(root, { recursive: true, force: true });
  });

  test("the PEM is written once as a 0600 file and the driver trusts that file over bolt://", () => {
    const { lib, calls } = fakeLib();
    buildBoltClient({ ...BASE, uri: "bolt+s://db:7687", trustedCertificatePem: PEM }, lib);
    const file = join(root, "libredb-neo4j-ca", `${digest}.pem`);
    expect(calls.driver[0][0]).toBe("bolt://db:7687");
    expect(calls.driver[0][2]).toMatchObject({
      encrypted: "ENCRYPTION_ON",
      trust: "TRUST_CUSTOM_CA_SIGNED_CERTIFICATES",
      trustedCertificates: [file],
      telemetryDisabled: true,
    });
    expect(readFileSync(file, "utf8")).toBe(PEM);
    // Windows keeps no POSIX mode bits; its per-user temp directory's ACL is what keeps the file private.
    if (POSIX) {
      expect(statSync(file).mode & 0o777).toBe(0o600);
      expect(statSync(join(root, "libredb-neo4j-ca")).mode & 0o777).toBe(0o700);
    }

    const before = statSync(file).mtimeMs;
    const again = fakeLib();
    buildBoltClient({ ...BASE, uri: "bolt+s://db:7687", trustedCertificatePem: PEM }, again.lib);
    expect((again.calls.driver[0][2] as { trustedCertificates: string[] }).trustedCertificates).toEqual([file]);
    expect(statSync(file).mtimeMs).toBe(before);
  });

  test("a file under the PEM's name with other content is refused", () => {
    const other = "-----BEGIN CERTIFICATE-----\nother\n-----END CERTIFICATE-----\n";
    const name = createHash("sha256").update(other).digest("hex");
    writeFileSync(join(root, "libredb-neo4j-ca", `${name}.pem`), "tampered", { mode: 0o600 });
    const { lib, calls } = fakeLib();
    const run = () => buildBoltClient({ ...BASE, uri: "bolt+s://db:7687", trustedCertificatePem: other }, lib);
    expect(run).toThrow(/does not hold the CA certificate/);
    expect(calls.driver).toEqual([]);
  });

  test.skipIf(!POSIX)("a CA directory others can write to is refused", () => {
    const dir = join(root, "libredb-neo4j-ca");
    chmodSync(dir, 0o777);
    try {
      const { lib } = fakeLib();
      expect(() =>
        buildBoltClient({ ...BASE, uri: "bolt+s://db:7687", trustedCertificatePem: `${PEM}\n` }, lib),
      ).toThrow(/writable by other users/);
    } finally {
      chmodSync(dir, 0o700);
    }
  });

  // A write that fails for any reason but an existing file is the filesystem's own error, not a refusal of
  // the file's content: a directory this user cannot write into fails with EACCES and that error surfaces.
  test.skipIf(!POSIX || process.getuid?.() === 0)(
    "a CA directory this user cannot write into fails with the filesystem's error",
    () => {
      const dir = join(root, "libredb-neo4j-ca");
      chmodSync(dir, 0o500);
      try {
        const { lib, calls } = fakeLib();
        expect(() =>
          buildBoltClient({ ...BASE, uri: "bolt+s://db:7687", trustedCertificatePem: `${PEM}\n\n` }, lib),
        ).toThrow(/EACCES|permission denied/i);
        expect(calls.driver).toEqual([]);
      } finally {
        chmodSync(dir, 0o700);
      }
    },
  );

  test("a CA directory path that is not a directory is refused", () => {
    const nested = mkdtempSync(join(root, "nested-"));
    writeFileSync(join(nested, "libredb-neo4j-ca"), "not a directory");
    pointTmpAt(nested);
    try {
      const { lib } = fakeLib();
      expect(() => buildBoltClient({ ...BASE, uri: "bolt+s://db:7687", trustedCertificatePem: PEM }, lib)).toThrow();
    } finally {
      pointTmpAt(root);
    }
  });

  test("a custom CA on a scheme other than bolt+s is refused", () => {
    for (const uri of ["bolt://db:7687", "bolt+ssc://db:7687"]) {
      const { lib, calls } = fakeLib();
      const error = (() => {
        try {
          buildBoltClient({ ...BASE, uri, trustedCertificatePem: PEM }, lib);
        } catch (caught) {
          return caught as GraphClientError;
        }
        throw new Error("expected a refusal");
      })();
      expect(error.category).toBe("tls");
      expect(calls.driver).toEqual([]);
    }
  });

  test("the directory is created when it does not exist", () => {
    rmSync(join(root, "libredb-neo4j-ca"), { recursive: true, force: true });
    mkdirSync(root, { recursive: true });
    const { lib } = fakeLib();
    buildBoltClient({ ...BASE, uri: "bolt+s://db:7687", trustedCertificatePem: PEM }, lib);
    expect(readFileSync(join(root, "libredb-neo4j-ca", `${digest}.pem`), "utf8")).toBe(PEM);
  });
});

describe("verify", () => {
  test("connectivity, then the server's address, agent and protocol version", async () => {
    const { lib } = fakeLib();
    expect(await buildBoltClient(BASE, lib).verify()).toEqual({
      address: "db:7687",
      agent: "Neo4j/5.26.0",
      protocolVersion: "5.8",
    });
  });

  test("a server info without its fields is a connection error", async () => {
    const { lib } = fakeLib({ serverInfo: {} });
    expect((await rejection(buildBoltClient(BASE, lib).verify())).category).toBe("connection");
  });

  test("a verify failure is classified", async () => {
    const { lib } = fakeLib({
      verifyError: new neo4j.Neo4jError("bad credentials", "Neo.ClientError.Security.Unauthorized", "42NFF", ""),
    });
    const error = await rejection(buildBoltClient(BASE, lib).verify());
    expect(error.category).toBe("auth");
    expect(error.code).toBe("Neo.ClientError.Security.Unauthorized");
    expect(error.message).toBe("bad credentials");
  });
});

describe("run", () => {
  test("a READ session with maxRows + 1 as fetch size, the literal statement and the timeout", async () => {
    const { lib, calls } = fakeLib({ records: [{ n: neo4j.int(1) }] });
    await buildBoltClient(BASE, lib).run("RETURN 1 AS n", {
      ...RUN,
      database: "movies",
      metadata: { app: "libredb" },
    });
    expect(calls.sessions).toEqual([{ database: "movies", defaultAccessMode: "READ", fetchSize: 101 }]);
    expect(calls.runs).toEqual([["RETURN 1 AS n", undefined, { timeout: 30000, metadata: { app: "libredb" } }]]);
  });

  test("no database and no metadata are sent as absent", async () => {
    const { lib, calls } = fakeLib();
    await buildBoltClient(BASE, lib).run("RETURN 1", RUN);
    expect(calls.sessions).toEqual([{ database: undefined, defaultAccessMode: "READ", fetchSize: 101 }]);
    expect(calls.runs[0][2]).toEqual({ timeout: 30000 });
  });

  test("the fetch size is capped at 1000", async () => {
    const { lib, calls } = fakeLib();
    await buildBoltClient(BASE, lib).run("RETURN 1", { ...RUN, maxRows: 5000 });
    expect(calls.sessions[0]).toMatchObject({ fetchSize: 1000 });
  });

  test("a run whose rows are read as they are asked for has the server send 50 at a time", async () => {
    const { lib, calls } = fakeLib();
    const client = buildBoltClient(BASE, lib);
    await client.read("RETURN 1", RUN);
    await client.read("RETURN 1", { ...RUN, maxRows: 9 });
    expect(calls.sessions).toMatchObject([{ fetchSize: 50 }, { fetchSize: 10 }]);
  });

  test("rows are converted, fields come from the result's keys, and the summary gives the query type", async () => {
    const { lib, calls } = fakeLib({
      records: [
        { n: neo4j.int("9223372036854775807"), f: Number.NaN },
        { n: neo4j.int(2), f: 1.5 },
      ],
      queryType: "r",
    });
    const result = await buildBoltClient(BASE, lib).run("MATCH (n) RETURN n", RUN);
    expect(result).toEqual({
      fields: ["n", "f"],
      rows: [
        { n: "9223372036854775807", f: "NaN" },
        { n: 2, f: 1.5 },
      ],
      truncated: false,
      queryType: "r",
    });
    expect(calls.completed).toBe(1);
    expect(calls.closes).toBe(1);
  });

  test("an empty result takes its fields from the result's keys", async () => {
    const { lib } = fakeLib({ keys: ["a", "b"], queryType: "rw" });
    expect(await buildBoltClient(BASE, lib).run("MATCH (a) RETURN a, 1 AS b", RUN)).toEqual({
      fields: ["a", "b"],
      rows: [],
      truncated: false,
      queryType: "rw",
    });
  });

  test("an empty output name, which Neo4j 5.26 answers for RETURN 1 AS ``, is named and keyed as (No column name)", async () => {
    const { lib } = fakeLib({ records: [{ "": 1, b: 2 }] });
    const result = await buildBoltClient(BASE, lib).run("RETURN 1 AS ``, 2 AS b", RUN);
    expect(result.fields).toEqual(["(No column name)", "b"]);
    expect(result.rows).toEqual([{ "(No column name)": 1, b: 2 }]);
  });

  test("an empty result names an empty key from the result's keys too", async () => {
    const { lib } = fakeLib({ keys: ["", "b"] });
    const result = await buildBoltClient(BASE, lib).run("MATCH (n) RETURN n.x AS ``, 1 AS b", RUN);
    expect(result.fields).toEqual(["(No column name)", "b"]);
  });

  test("a query type the driver does not document is left out", async () => {
    const { lib } = fakeLib({ queryType: "x" });
    const result = await buildBoltClient(BASE, lib).run("RETURN 1", RUN);
    expect(result).not.toHaveProperty("queryType");
  });

  test("a record beyond maxRows truncates, stops the stream and never reads the summary", async () => {
    const { lib, calls } = fakeLib({ records: [{ i: 1 }, { i: 2 }, { i: 3 }, { i: 4 }] });
    const result = await buildBoltClient(BASE, lib).run("UNWIND range(1, 4) AS i RETURN i", { ...RUN, maxRows: 2 });
    expect(result).toEqual({ fields: ["i"], rows: [{ i: 1 }, { i: 2 }], truncated: true });
    expect(calls.completed).toBe(0);
    expect(calls.yielded).toBe(3);
    expect(calls.closes).toBe(1);
  });

  test("exactly maxRows records is not a truncation", async () => {
    const { lib, calls } = fakeLib({ records: [{ i: 1 }, { i: 2 }] });
    const result = await buildBoltClient(BASE, lib).run("RETURN 1", { ...RUN, maxRows: 2 });
    expect(result.truncated).toBe(false);
    expect(calls.completed).toBe(1);
  });

  test("an oversized cell is replaced and its column named once in the warnings", async () => {
    const big = "x".repeat(MAX_CELL_JSON_BYTES);
    let deep: unknown = 1;
    for (let i = 0; i < 40; i++) deep = [deep];
    const { lib } = fakeLib({
      records: [
        { doc: big, ok: 1, tree: deep },
        { doc: big, ok: 2, tree: 1 },
      ],
    });
    const result = await buildBoltClient(BASE, lib).run("RETURN 1", RUN);
    expect(result.rows).toEqual([
      { doc: `<value too large: ${MAX_CELL_JSON_BYTES + 2} bytes>`, ok: 1, tree: "<value nested too deeply>" },
      { doc: `<value too large: ${MAX_CELL_JSON_BYTES + 2} bytes>`, ok: 2, tree: 1 },
    ]);
    expect(result.warnings).toEqual([
      "A value in column doc was larger than 1 MiB as JSON and was replaced by its size.",
      "A value in column tree was nested deeper than 32 levels and was replaced.",
    ]);
  });

  /** Texts that take what `bytes` leaves beside `cells` in their row, none of them near the bound of a cell. */
  function filled(cells: readonly unknown[], bytes: number): string[] {
    const texts = Array.from({ length: Math.floor((bytes - 100_000) / 800_003) }, () => "x".repeat(800_000));
    const without = encodedRowBytes([...cells.map(toJsonValue), ...texts, ""]);
    texts.push("y".repeat(bytes - without));
    return texts;
  }

  test("a row is measured as the host measures it: one that fills a page is whole, one byte more is not", async () => {
    const { Node, Path, PathSegment, Point, Relationship } = neo4j.types;
    const node = new Node(neo4j.int(1), ["Person"], { name: "Al\u4e16ce" }, "4:db:1");
    const loop = new Relationship(neo4j.int(2), neo4j.int(1), neo4j.int(1), "R", {}, "5:db:2", "4:db:1", "4:db:1");
    const cells = [
      null,
      false,
      neo4j.int(-12),
      neo4j.int("9223372036854775807"),
      1.5,
      Number.NaN,
      'a "text"\n\ud800',
      new Int8Array([0, -1]),
      new neo4j.types.Date(2024, 3, 10),
      new Point(neo4j.int(7203), 1, 2),
      { $: neo4j.int(1), v: [{}] },
      new Path(node, node, [new PathSegment(node, loop, node)]),
    ];
    const read = async (bytes: number) => {
      const values = [...cells, ...filled(cells, bytes)];
      const { lib } = fakeLib({ records: [Object.fromEntries(values.map((value, index) => [`c${index}`, value]))] });
      const { rows, warnings } = await buildBoltClient(BASE, lib).read("RETURN 1", RUN);
      return { row: rows[0], warnings };
    };
    const full = await read(MAX_ROW_BYTES);
    expect(encodedRowBytes(full.row)).toBe(MAX_ROW_BYTES);
    expect(full.warnings).toEqual([]);

    const over = await read(MAX_ROW_BYTES + 1);
    // The last of the largest, and only that one.
    expect(over.row.at(-2)).toBe("<value too large: 800002 bytes>");
    expect(over.row.filter((value) => String(value).startsWith("<value too large"))).toHaveLength(1);
    expect(over.warnings).toEqual([
      "A value in column c52 was replaced by its size, since its row was too large to be answered whole.",
    ]);

    // Without the largest the row would fit, but not with the text in its place.
    const two = await read(MAX_ROW_BYTES + 800_003 - 10);
    expect(two.row.filter((value) => String(value).startsWith("<value too large"))).toHaveLength(2);
    expect(encodedRowBytes(two.row)).toBeLessThanOrEqual(MAX_ROW_BYTES);
  });

  test("a result of as many columns as are read is read, and one of more is refused before its first row", async () => {
    // Six bytes of each letter as JSON and one on the wire, so that most of the row is replaced here.
    const cells = Array.from({ length: 10_000 }, () => "\u0001".repeat(3_300));
    const run = (count: number) => {
      const { lib } = fakeLib({
        keys: Array.from({ length: count }, (_, index) => `c${index}`),
        records: [cells as never],
      });
      return buildBoltClient(BASE, lib);
    };
    const { rows } = await run(10_000).read("RETURN 1", RUN);
    expect(rows[0]).toHaveLength(10_000);
    expect(encodedRowBytes(rows[0]!)).toBeLessThanOrEqual(MAX_ROW_BYTES);
    const failed = await rejection(run(10_001).read("RETURN 1", RUN));
    expect(failed.category).toBe("too-large");
    expect(failed.message).toBe(
      "The result has 10001 columns, more than the 10000 that are read, so it was not read: return fewer",
    );
  });

  test("a result needed whole is read up to 32 MiB, and not a byte further", async () => {
    const texts = Array.from({ length: 32 }, () => "x".repeat(1_000_000));
    const taken = texts.reduce((sum, text) => sum + encodedRowBytes([text]), 0);
    const run = (last: number) => {
      const { lib } = fakeLib({ records: [...texts, "x".repeat(last / 2), "x".repeat(last / 2)].map((t) => ({ t })) });
      return buildBoltClient(BASE, lib).run("RETURN 1", RUN);
    };
    const left = COLLECTED_MAX_BYTES - taken - 2 * encodedRowBytes([""]);
    expect((await run(left)).rows).toHaveLength(34);
    const failed = await rejection(run(left + 2));
    expect(failed.category).toBe("too-large");
    expect((failed as ResultTooLargeError).bytes).toBe(COLLECTED_MAX_BYTES + 2);
  });

  test("a result needed whole is read up to the bytes its caller allows, and not a byte further", async () => {
    const records = Array.from({ length: 3 }, () => ({ t: "x".repeat(100) }));
    const run = (maxBytes: number) =>
      buildBoltClient(BASE, fakeLib({ records }).lib).run("RETURN 1", { ...RUN, maxBytes });
    const taken = 3 * encodedRowBytes(["x".repeat(100)]);

    expect((await run(taken)).rows).toEqual(records);
    expect(await rejection(run(taken - 1))).toMatchObject({ category: "too-large", bytes: taken });
  });

  test("nothing of a run is left once it is over: no timer, no listener, nothing the client holds", async () => {
    const { lib } = fakeLib({ records: [{ i: 1 }] });
    const client = buildBoltClient(BASE, lib);
    const { signal } = new AbortController();
    const clear = spyOn(globalThis, "clearTimeout");
    const set = spyOn(globalThis, "setTimeout");
    try {
      await client.run("RETURN 1", { ...RUN, signal });
      const timer = set.mock.calls.findIndex(([, ms]) => ms === RUN.timeoutMs + 1_000);
      expect(clear.mock.calls.some(([cleared]) => cleared === set.mock.results[timer]!.value)).toBe(true);
    } finally {
      clear.mockRestore();
      set.mockRestore();
    }
    expect(getEventListeners(signal, "abort")).toEqual([]);

    const promises = () => {
      Bun.gc(true);
      return heapStats().objectTypeCounts.Promise ?? 0;
    };
    const before = promises();
    for (let i = 0; i < 2_000; i++) await client.run("RETURN 1", RUN);
    expect(promises() - before).toBeLessThan(500);
  });

  test("the session is closed when the run throws, and the error is classified", async () => {
    const { lib, calls } = fakeLib({
      runError: new neo4j.Neo4jError("Invalid input 'MATC'", "Neo.ClientError.Statement.SyntaxError", "42001", ""),
    });
    const error = await rejection(buildBoltClient(BASE, lib).run("MATC (n) RETURN n", RUN));
    expect(error.category).toBe("syntax");
    expect(error.message).toBe("Invalid input 'MATC'");
    expect(calls.closes).toBe(1);
  });

  test("an error during iteration is classified and the session closed", async () => {
    const { lib, calls } = fakeLib({
      records: [{ i: 1 }],
      iterateError: new neo4j.Neo4jError("/ by zero", "Neo.ClientError.Statement.ArithmeticError", "22012", ""),
    });
    const error = await rejection(buildBoltClient(BASE, lib).run("RETURN 1/0", RUN));
    expect(error.category).toBe("query");
    expect(error.code).toBe("Neo.ClientError.Statement.ArithmeticError");
    expect(calls.closes).toBe(1);
  });

  test("a column named __proto__ is a key of the row, not its prototype", async () => {
    const { lib } = fakeLib({ records: [JSON.parse('{"__proto__": 1, "b": 2}') as Record<string, unknown>] });
    const result = await buildBoltClient(BASE, lib).run("RETURN 1 AS `__proto__`, 2 AS b", RUN);
    expect(result.fields).toEqual(["__proto__", "b"]);
    const [row] = result.rows;
    expect(Object.getPrototypeOf(row)).toBe(Object.prototype);
    expect(Object.keys(row)).toEqual(["__proto__", "b"]);
    expect(JSON.stringify(row)).toBe('{"__proto__":1,"b":2}');
  });

  test("a session the driver refuses to open is a classified error, and nothing is left to close", async () => {
    const { lib, calls } = fakeLib({ sessionError: new Error("The fetch size must be a positive number") });
    const error = await rejection(buildBoltClient(BASE, lib).run("RETURN 1", RUN));
    expect(error.category).toBe("query");
    expect(error.message).toBe("The fetch size must be a positive number");
    expect(calls.runs).toEqual([]);
    expect(calls.closes).toBe(0);
  });

  test("a close failure after a complete result is a classified error", async () => {
    const lost = fakeLib({
      records: [{ i: 1 }],
      closeError: new neo4j.Neo4jError("connection lost", "ServiceUnavailable", "08000", ""),
    });
    const error = await rejection(buildBoltClient(BASE, lost.lib).run("RETURN 1 AS i", RUN));
    expect(error.category).toBe("connection");
    expect(error.message).toBe("connection lost");
    expect(lost.calls.closes).toBe(1);

    const raw = fakeLib({ records: [{ i: 1 }], closeError: new Error("socket hang up") });
    const rawError = await rejection(buildBoltClient(BASE, raw.lib).run("RETURN 1 AS i", RUN));
    expect(rawError.category).toBe("query");
    expect(rawError.message).toBe("socket hang up");
  });

  test("a close failure after a run error leaves the run's error", async () => {
    const { lib, calls } = fakeLib({
      runError: new neo4j.Neo4jError("Invalid input 'MATC'", "Neo.ClientError.Statement.SyntaxError", "42001", ""),
      closeError: new Error("socket hang up"),
    });
    const error = await rejection(buildBoltClient(BASE, lib).run("MATC (n) RETURN n", RUN));
    expect(error.category).toBe("syntax");
    expect(error.message).toBe("Invalid input 'MATC'");
    expect(calls.closes).toBe(1);
  });

  test("close closes the driver", async () => {
    const { lib, calls } = fakeLib();
    await buildBoltClient(BASE, lib).close();
    expect(calls.driverCloses).toBe(1);
  });
});

describe("cancel and timeout", () => {
  test("an abort closes the session at once and the run rejects as cancelled", async () => {
    const { lib, calls } = fakeLib({ hang: true });
    const controller = new AbortController();
    const running = buildBoltClient(BASE, lib).run("UNWIND range(1, 2000000000) AS i RETURN count(i)", {
      ...RUN,
      signal: controller.signal,
    });
    await Bun.sleep(5);
    expect(calls.closes).toBe(0);
    controller.abort();
    expect(calls.closes).toBe(1);
    const error = await rejection(running);
    expect(error.category).toBe("cancelled");
    expect(calls.closes).toBe(1);
  });

  test("a close failure on abort leaves the cancellation", async () => {
    const { lib, calls } = fakeLib({ hang: true, closeError: new Error("socket hang up") });
    const controller = new AbortController();
    const running = buildBoltClient(BASE, lib).run("RETURN 1", { ...RUN, signal: controller.signal });
    await Bun.sleep(5);
    controller.abort();
    const error = await rejection(running);
    expect(error.category).toBe("cancelled");
    expect(calls.closes).toBe(1);
  });

  test("an already aborted signal opens no session", async () => {
    const { lib, calls } = fakeLib();
    const controller = new AbortController();
    controller.abort();
    const error = await rejection(buildBoltClient(BASE, lib).run("RETURN 1", { ...RUN, signal: controller.signal }));
    expect(error.category).toBe("cancelled");
    expect(calls.sessions).toEqual([]);
  });

  test("an abort after the run finished changes nothing", async () => {
    const { lib, calls } = fakeLib({ records: [{ i: 1 }] });
    const controller = new AbortController();
    const result = await buildBoltClient(BASE, lib).run("RETURN 1 AS i", { ...RUN, signal: controller.signal });
    controller.abort();
    expect(result.rows).toEqual([{ i: 1 }]);
    expect(calls.closes).toBe(1);
  });

  test("the client's timer closes the session one second after the server timeout", async () => {
    const { lib, calls } = fakeLib({ hang: true });
    const started = performance.now();
    const error = await rejection(
      buildBoltClient(BASE, lib).run("CALL { MATCH (n) RETURN n }", { ...RUN, timeoutMs: 20 }),
    );
    const elapsed = performance.now() - started;
    expect(error.category).toBe("timeout");
    expect(error.message).toContain("20 ms");
    expect(elapsed).toBeGreaterThanOrEqual(1000);
    expect(calls.closes).toBe(1);
  });

  test("the longest query timeout Studio takes does not end the run at once", async () => {
    const { lib, calls } = fakeLib({ hang: true });
    const controller = new AbortController();
    const running = rejection(
      buildBoltClient(BASE, lib).run("RETURN 1", { ...RUN, timeoutMs: 2_147_483_647, signal: controller.signal }),
    );
    await Bun.sleep(30);
    expect(calls.closes).toBe(0);
    controller.abort();
    expect((await running).category).toBe("cancelled");
  });
});

describe("error categories", () => {
  const server = (code: string, message = "server says no") => new neo4j.Neo4jError(message, code, "50N42", "");
  const cases: Array<[string, unknown, string]> = [
    ["Unauthorized", server("Neo.ClientError.Security.Unauthorized"), "auth"],
    ["another security code", server("Neo.ClientError.Security.AuthenticationRateLimit"), "auth"],
    ["Forbidden", server("Neo.ClientError.Security.Forbidden"), "forbidden"],
    ["AccessMode", server("Neo.ClientError.Statement.AccessMode"), "access-mode"],
    ["SyntaxError", server("Neo.ClientError.Statement.SyntaxError"), "syntax"],
    [
      "TransactionTimedOutClientConfiguration",
      server("Neo.ClientError.Transaction.TransactionTimedOutClientConfiguration"),
      "timeout",
    ],
    ["TransactionTimedOut", server("Neo.ClientError.Transaction.TransactionTimedOut"), "timeout"],
    ["Terminated", server("Neo.ClientError.Transaction.Terminated"), "cancelled"],
    ["a server code that names a certificate", server("Neo.ClientError.Statement.TypeError", "certificate"), "query"],
    ["another server code", server("Neo.DatabaseError.General.UnknownError"), "query"],
    ["ServiceUnavailable", new neo4j.Neo4jError("no server", "ServiceUnavailable", "08000", ""), "connection"],
    ["SessionExpired", new neo4j.Neo4jError("gone", "SessionExpired", "08000", ""), "connection"],
    [
      "a refused socket inside a driver error",
      new neo4j.Neo4jError("connect ECONNREFUSED 127.0.0.1:7687", "ServiceUnavailable", "08000", ""),
      "connection",
    ],
    ["a raw socket error", Object.assign(new Error("getaddrinfo ENOTFOUND db"), { code: "ENOTFOUND" }), "connection"],
    ["a raw timeout", Object.assign(new Error("connect ETIMEDOUT"), { code: "ETIMEDOUT" }), "connection"],
    ["a socket code only in the text", new Error("connect ECONNREFUSED 10.0.0.1:7687"), "connection"],
    ["a GQL connection status without a code", { message: "lost", gqlStatus: "08N06" }, "connection"],
    [
      "a self-signed certificate",
      new neo4j.Neo4jError(
        "Server certificate is not trusted. Socket responded with: DEPTH_ZERO_SELF_SIGNED_CERT self-signed certificate",
        "ServiceUnavailable",
        "08000",
        "",
      ),
      "tls",
    ],
    ["a self signed chain", new Error("self signed certificate in certificate chain"), "tls"],
    ["a CERT_ code", Object.assign(new Error("handshake failed"), { code: "CERT_HAS_EXPIRED" }), "tls"],
    ["an ERR_TLS code", Object.assign(new Error("handshake"), { code: "ERR_TLS_CERT_ALTNAME_INVALID" }), "tls"],
    ["a certificate message", new Error("Hostname/IP does not match certificate's altnames"), "tls"],
    ["anything else", new Error("something odd"), "query"],
    ["a thrown string", "plain text", "query"],
  ];

  test.each(cases)("%s", async (_, thrown, category) => {
    const { lib } = fakeLib({ runError: thrown });
    const error = await rejection(buildBoltClient(BASE, lib).run("RETURN 1", RUN));
    expect(error.category).toBe(category as GraphClientError["category"]);
  });

  test("the server's message and code are kept", async () => {
    const { lib } = fakeLib({
      runError: server("Neo.ClientError.Statement.AccessMode", "Writing in read access mode"),
    });
    const error = await rejection(buildBoltClient(BASE, lib).run("CREATE ()", RUN));
    expect(error.message).toBe("Writing in read access mode");
    expect(error.code).toBe("Neo.ClientError.Statement.AccessMode");
  });

  test("an error without a code carries none", async () => {
    const { lib } = fakeLib({ runError: new Error("something odd") });
    const error = await rejection(buildBoltClient(BASE, lib).run("RETURN 1", RUN));
    expect("code" in error).toBe(false);
    expect(error.message).toBe("something odd");
  });

  test("a thrown string becomes the message", async () => {
    const { lib } = fakeLib({ runError: "plain text" });
    expect((await rejection(buildBoltClient(BASE, lib).run("RETURN 1", RUN))).message).toBe("plain text");
  });
});
