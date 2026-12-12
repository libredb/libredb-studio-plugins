/**
 * What a PostgreSQL connection string may state, held through the session's open.
 *
 * TLS is set in the connection's SSL / TLS settings: a CA, a client certificate and a client key are handed on as the
 * PEM text the connection holds. A connection string that names a certificate or key file (`sslrootcert`, `sslcert`,
 * `sslkey`) is refused by the parameter's name before `pg` is handed anything. A string's own
 * TLS (`sslmode`, `ssl`, `sslnegotiation`) is refused where the connection's settings choose a mode that encrypts,
 * since `pg` would lay it over that mode; where they choose none, or disable, the string's TLS decides.
 *
 * A local listener stands in for the server and drops every socket, so a session the package admits fails after the
 * dial; one it refuses dials nothing.
 */
import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from "bun:test";
import fs, { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  certificateFileParameterRefused,
  connectionStringTLSBesideMode,
  postgresPoolConfig,
  readEndpoint,
} from "../../src/connection";
import { ConnectionError, DatabaseConfigError } from "../../src/errors";
import { PostgresSession } from "../../src/session";
import { openContext, recordingEgress } from "../helpers/open-context";

const DB_HOST = "db.example.test";
const FAST_POOL = { min: 0, max: 1, idleTimeout: 1_000, acquireTimeout: 5_000 } as const;

let dropping: Server;
let port: number;
let accepted = 0;
const open = new Set<Socket>();
let directory: string;
let planted: string;

beforeAll(async () => {
  dropping = createServer((socket) => {
    accepted++;
    open.add(socket);
    socket.on("close", () => open.delete(socket));
    socket.destroy();
  });
  await new Promise<void>((resolve) => dropping.listen(0, "127.0.0.1", resolve));
  port = (dropping.address() as { port: number }).port;
  directory = mkdtempSync(join(tmpdir(), "pg-string-"));
  planted = join(directory, "planted.pem");
  writeFileSync(planted, "-----BEGIN CERTIFICATE-----\nAA==\n-----END CERTIFICATE-----\n");
});

afterAll(async () => {
  for (const socket of open) socket.destroy();
  await new Promise<void>((resolve) => dropping.close(() => resolve()));
  rmSync(directory, { recursive: true, force: true });
});

afterEach(() => {
  accepted = 0;
});

/** The rejection of `promise`, or a failed expectation when it resolves. */
async function rejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error("expected a rejection");
}

/** The paths under the test's directory that `fs` was asked to read while `run` ran. */
async function filesReadDuring(run: () => Promise<unknown>): Promise<string[]> {
  const read: string[] = [];
  const sync = spyOn(fs, "readFileSync");
  const viaCallback = spyOn(fs, "readFile");
  try {
    await run();
  } finally {
    for (const call of [...sync.mock.calls, ...viaCallback.mock.calls]) {
      const path = String(call[0]);
      if (path.startsWith(directory)) read.push(path);
    }
    sync.mockRestore();
    viaCallback.mockRestore();
  }
  return read;
}

describe("a certificate or key file named in the connection string", () => {
  for (const parameter of ["sslrootcert", "sslcert", "sslkey"]) {
    test(`${parameter} is refused by name before pg is handed anything`, async () => {
      const egress = recordingEgress();
      const session = new PostgresSession(
        openContext(
          { connectionString: `postgresql://studio@${DB_HOST}:${port}/app?${parameter}=${planted}` },
          { socketEgress: egress, pool: FAST_POOL },
        ),
      );

      let failure: unknown;
      const read = await filesReadDuring(async () => {
        failure = await rejection(session.connect());
      });

      expect(failure).toBeInstanceOf(DatabaseConfigError);
      expect((failure as Error).message).toBe(certificateFileParameterRefused(parameter));
      expect(read).toEqual([]);
      expect(egress.asked).toEqual([]);
      expect(accepted).toBe(0);
    });
  }

  test("the parameter is matched in any letter case and named as written", async () => {
    const session = new PostgresSession(
      openContext(
        { connectionString: `postgresql://studio@${DB_HOST}:${port}/app?SSLRootCert=${planted}` },
        { pool: FAST_POOL },
      ),
    );

    const failure = await rejection(session.connect());

    expect((failure as Error).message).toBe(certificateFileParameterRefused("SSLRootCert"));
  });

  for (const [form, connectionString] of [
    ["an empty host", "postgresql://studio@/app?sslcert=/x/client.pem"],
    ["a space in a value", "postgresql://studio@db.example.test/app?application_name=a b&sslcert=/x/client.pem"],
    ["a broken percent escape", "postgresql://studio@db.example.test/app?application_name=%zz&sslcert=/x/client.pem"],
  ] as const) {
    test(`it is read as pg reads a string with ${form}`, async () => {
      const session = new PostgresSession(openContext({ connectionString }, { pool: FAST_POOL }));

      const failure = await rejection(session.connect());

      expect((failure as Error).message).toBe(certificateFileParameterRefused("sslcert"));
    });
  }

  test("it is refused whatever TLS mode the connection's settings state", async () => {
    const session = new PostgresSession(
      openContext(
        { connectionString: `postgresql://studio@${DB_HOST}:${port}/app?sslkey=${planted}` },
        { pool: FAST_POOL, tls: { mode: "verify-full", caCert: "PEM" } },
      ),
    );

    const failure = await rejection(session.connect());

    expect((failure as Error).message).toBe(certificateFileParameterRefused("sslkey"));
    expect(certificateFileParameterRefused("sslkey")).toBe(
      "The connection string names a file with sslkey, which Studio does not open. Remove sslkey from the " +
        "connection string and paste the certificate or key into the connection's SSL / TLS settings instead.",
    );
  });
});

describe("the connection string's own TLS", () => {
  for (const query of ["sslmode=disable", "sslmode=require", "ssl=true", "ssl=no-verify", "sslnegotiation=direct"]) {
    const name = query.slice(0, query.indexOf("="));
    test(`${query} is refused where the connection's settings state a mode`, async () => {
      const egress = recordingEgress();
      const session = new PostgresSession(
        openContext(
          { connectionString: `postgresql://studio@${DB_HOST}:${port}/app?${query}` },
          { socketEgress: egress, pool: FAST_POOL, tls: { mode: "verify-full" } },
        ),
      );

      const failure = await rejection(session.connect());

      expect(failure).toBeInstanceOf(DatabaseConfigError);
      expect((failure as Error).message).toBe(connectionStringTLSBesideMode(name, "verify-full"));
      expect(egress.asked).toEqual([]);
      expect(accepted).toBe(0);
    });
  }

  test("the refusal says where TLS is set", () => {
    expect(connectionStringTLSBesideMode("sslmode", "require")).toBe(
      'The connection string sets TLS with sslmode, and the connection\'s SSL / TLS settings choose "require". ' +
        "Remove sslmode from the connection string, or set SSL / TLS to disable so the connection string decides.",
    );
  });

  test("where the settings state no mode, the string's sslmode decides and the server is dialled", async () => {
    const egress = recordingEgress();
    const session = new PostgresSession(
      openContext(
        { connectionString: `postgresql://studio@${DB_HOST}:${port}/app?sslmode=require` },
        { socketEgress: egress, pool: FAST_POOL },
      ),
    );

    const failure = await rejection(session.connect());

    expect(failure).toBeInstanceOf(ConnectionError);
    expect(egress.asked).toEqual([DB_HOST]);
    expect(accepted).toBe(1);
  });

  test("where the settings choose disable, the string's sslmode decides and the server is dialled", async () => {
    const egress = recordingEgress();
    const session = new PostgresSession(
      openContext(
        { connectionString: `postgresql://studio@${DB_HOST}:${port}/app?sslmode=require` },
        { socketEgress: egress, pool: FAST_POOL, tls: { mode: "disable" } },
      ),
    );

    const failure = await rejection(session.connect());

    expect(failure).toBeInstanceOf(ConnectionError);
    expect(egress.asked).toEqual([DB_HOST]);
    expect(accepted).toBe(1);
  });

  test("a string with no TLS parameter beside a stated mode is dialled", async () => {
    const egress = recordingEgress();
    const session = new PostgresSession(
      openContext(
        { connectionString: `postgresql://studio@${DB_HOST}:${port}/app?application_name=x` },
        { socketEgress: egress, pool: FAST_POOL, tls: { mode: "require" } },
      ),
    );

    const failure = await rejection(session.connect());

    expect(failure).toBeInstanceOf(ConnectionError);
    expect(accepted).toBe(1);
  });
});

describe("a connection string's other parameters", () => {
  for (const query of ["stream=x", "log=x", "max=999", "idleTimeoutMillis=0", "connectionTimeoutMillis=0", "min=50"]) {
    test(`${query} leaves the pool and its socket as Studio sets them, and the server is dialled through egress`, async () => {
      const egress = recordingEgress();
      const session = new PostgresSession(
        openContext(
          { connectionString: `postgresql://studio:pw@${DB_HOST}:${port}/app?${query}` },
          { socketEgress: egress, pool: FAST_POOL },
        ),
      );

      const failure = await rejection(session.connect());

      expect(failure).toBeInstanceOf(ConnectionError);
      expect(egress.asked).toEqual([DB_HOST]);
      expect(accepted).toBe(1);
    });
  }

  test("only the connection parameters pg reads reach the pool's options", () => {
    const ctx = openContext(
      {
        connectionString:
          `postgresql://studio:pw@${DB_HOST}:${port}/app?stream=x&log=x&max=999&min=50&idleTimeoutMillis=0` +
          "&connectionTimeoutMillis=0&maxUses=1&application_name=reports&options=-c%20search_path%3Dapp",
      },
      { pool: FAST_POOL },
    );
    const endpoint = readEndpoint(ctx.connection);
    const config = postgresPoolConfig({
      ctx,
      endpoint,
      database: endpoint.database,
      lookupOf: () => {
        throw new Error("not dialled");
      },
    });

    expect(config).toMatchObject({
      min: FAST_POOL.min,
      max: FAST_POOL.max,
      idleTimeoutMillis: FAST_POOL.idleTimeout,
      connectionTimeoutMillis: FAST_POOL.acquireTimeout,
      application_name: "reports",
      options: "-c search_path=app",
    });
    expect(typeof config.stream).toBe("function");
    expect(config).not.toHaveProperty("log");
    expect(config).not.toHaveProperty("maxUses");
  });
});
