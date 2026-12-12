/**
 * A PostgreSQL open takes the user, the password, the host, the port, the database and the TLS mode only from the
 * connection.
 *
 * `pg` reads a value the connection leaves out from the process: the user from `PGUSER` and then the operating system's
 * user, the password from `PGPASSWORD` and then the `.pgpass` file (`PGPASSFILE`, or the home directory's), the
 * database from `PGDATABASE`, the host and port from `PGHOST` and `PGPORT`, and TLS from `PGSSLMODE`
 * (`ConnectionParameters` and `Client._getPassword` in pg's lib/). The package hands every one of them explicitly, from
 * the connection's fields or from its connection string as pg-connection-string reads it, so none is read:
 * a connection that states no user, or a string that names no host, is refused before anything is dialled; one that
 * states no database opens the database named after its user, as `pg` does with no environment; one that states no
 * TLS mode opens without TLS; and one that states no password is refused when the server asks for one, while a server
 * that asks for none is signed in to.
 *
 * Each `PG*` variable and `PGPASSFILE` is planted for this file's process, which runs alone, and restored after; one
 * test plants a `.pgpass` in a temporary `HOME` in place of `PGPASSFILE`. A
 * local listener stands in for the server: it records the startup message's parameters and the password message, and
 * either asks for a cleartext password or answers that none is needed, then ends the connection.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  POSTGRES_NO_HOST,
  POSTGRES_NO_USER,
  POSTGRES_PASSWORD_NOT_STATED,
  POSTGRES_STRING_NO_USER,
  POSTGRES_STRING_PASSWORD_NOT_STATED,
  postgresPoolConfig,
  readEndpoint,
} from "../../src/connection";
import { DatabaseConfigError } from "../../src/errors";
import { PostgresSession } from "../../src/session";
import { openContext, recordingEgress } from "../helpers/open-context";

const DB_HOST = "db.example.test";
const FAST_POOL = { min: 0, max: 1, idleTimeout: 1_000, acquireTimeout: 5_000 } as const;

/** What the listener was sent on one connection. */
interface Received {
  sslRequest: boolean;
  startup?: Record<string, string>;
  password?: string;
}

const received: Received[] = [];
/** Whether the listener asks for a cleartext password, or answers that none is needed. */
let asksPassword = true;
let server: Server;
let port: number;
const open = new Set<Socket>();
let directory: string;

const PLANTED: Record<string, string> = {
  PGUSER: "planted_user",
  PGPASSWORD: "planted-password",
  PGDATABASE: "planted_database",
  PGHOST: "planted.example.test",
  PGPORT: "1",
  PGSSLMODE: "require",
};
const saved = new Map<string, string | undefined>();

/** A backend message of `type` with `body`. */
function message(type: string, body: Buffer): Buffer {
  const header = Buffer.alloc(5);
  header.write(type, 0, "ascii");
  header.writeInt32BE(body.length + 4, 1);
  return Buffer.concat([header, body]);
}

/** An authentication request message of `code`: 3 asks for a cleartext password, 0 answers that none is needed. */
function authentication(code: number): Buffer {
  const body = Buffer.alloc(4);
  body.writeInt32BE(code, 0);
  return message("R", body);
}

beforeAll(async () => {
  directory = mkdtempSync(join(tmpdir(), "pg-stated-"));
  const passfile = join(directory, "pgpass");
  writeFileSync(passfile, "*:*:*:*:planted-passfile-password\n", { mode: 0o600 });
  for (const [name, value] of Object.entries({ ...PLANTED, PGPASSFILE: passfile })) {
    saved.set(name, process.env[name]);
    process.env[name] = value;
  }

  server = createServer((socket) => {
    const record: Received = { sslRequest: false };
    received.push(record);
    open.add(socket);
    socket.on("close", () => open.delete(socket));
    socket.on("error", () => {});
    let pending = Buffer.alloc(0);
    socket.on("data", (chunk: Buffer) => {
      pending = Buffer.concat([pending, chunk]);
      while (record.startup === undefined && pending.length >= 8 && pending.length >= pending.readInt32BE(0)) {
        const length = pending.readInt32BE(0);
        const code = pending.readInt32BE(4);
        const fields = pending.subarray(8, length).toString("utf8").split("\0");
        pending = pending.subarray(length);
        if (code === 80877103) {
          record.sslRequest = true;
          socket.write("N");
          continue;
        }
        const startup: Record<string, string> = {};
        for (let index = 0; index + 1 < fields.length; index += 2) {
          if (fields[index]) startup[fields[index]] = fields[index + 1];
        }
        record.startup = startup;
        if (!asksPassword) {
          socket.end(authentication(0));
          return;
        }
        socket.write(authentication(3));
      }
      if (record.startup !== undefined && pending.length >= 5 && pending.length >= 1 + pending.readInt32BE(1)) {
        if (pending[0] === "p".charCodeAt(0)) {
          record.password = pending
            .subarray(5, 1 + pending.readInt32BE(1))
            .toString("utf8")
            .replace(/\0$/, "");
        }
        socket.end(message("E", Buffer.from("SFATAL\0C28P01\0Mpassword authentication failed\0\0", "utf8")));
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as { port: number }).port;
});

afterAll(async () => {
  for (const [name, value] of saved) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  for (const socket of open) socket.destroy();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  rmSync(directory, { recursive: true, force: true });
});

beforeEach(() => {
  received.length = 0;
  asksPassword = true;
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

/** The failure of opening `connection`, through a recording egress service. */
async function openFailure(connection: Record<string, string | number>) {
  const egress = recordingEgress();
  const session = new PostgresSession(openContext(connection, { socketEgress: egress, pool: FAST_POOL }));
  return { failure: await rejection(session.connect()), egress };
}

describe("a connection that states no password", () => {
  for (const [form, connection, refusal] of [
    ["on fields", () => ({ host: DB_HOST, port, user: "studio", database: "app" }), POSTGRES_PASSWORD_NOT_STATED],
    [
      "by its connection string",
      () => ({ connectionString: `postgresql://studio@${DB_HOST}:${port}/app`, password: "beside" }),
      POSTGRES_STRING_PASSWORD_NOT_STATED,
    ],
  ] as const) {
    test(`${form} is refused when the server asks for one, and no password is sent`, async () => {
      const { failure } = await openFailure(connection());

      expect(failure).toBeInstanceOf(DatabaseConfigError);
      expect((failure as Error).message).toBe(refusal);
      expect(received.map(({ password }) => password)).toEqual([undefined]);
    });
  }

  test("is signed in to a server that asks for none", async () => {
    asksPassword = false;

    const { failure } = await openFailure({ connectionString: `postgresql://studio@${DB_HOST}:${port}/app` });

    expect((failure as Error).message).not.toBe(POSTGRES_PASSWORD_NOT_STATED);
    expect(received).toHaveLength(1);
    expect(received[0]?.startup?.user).toBe("studio");
    expect(received[0]?.password).toBeUndefined();
  });

  test("the refusal says where the password is stated, for each shape of connection", () => {
    expect(POSTGRES_PASSWORD_NOT_STATED).toBe(
      "The PostgreSQL server asks for a password, and this connection states none. Enter the password in the " +
        "connection's Password field.",
    );
    expect(POSTGRES_STRING_PASSWORD_NOT_STATED).toBe(
      "The PostgreSQL server asks for a password, and the connection string states none. A connection string is " +
        "read on its own, so name the password in it, as postgresql://user:password@host/database.",
    );
  });
});

describe("a connection on fields that states no password, whatever its HOME holds", () => {
  test("is refused when the server asks for one, and no password is sent", async () => {
    const home = mkdtempSync(join(tmpdir(), "pg-home-"));
    writeFileSync(join(home, ".pgpass"), "*:*:*:*:planted-home-password\n", { mode: 0o600 });
    const passfile = process.env.PGPASSFILE;
    const savedHome = process.env.HOME;
    delete process.env.PGPASSFILE;
    process.env.HOME = home;
    try {
      const { failure } = await openFailure({ host: DB_HOST, port, user: "studio", database: "app" });

      expect((failure as Error).message).toBe(POSTGRES_PASSWORD_NOT_STATED);
      expect(received.map(({ password }) => password)).toEqual([undefined]);
    } finally {
      process.env.PGPASSFILE = passfile;
      if (savedHome === undefined) delete process.env.HOME;
      else process.env.HOME = savedHome;
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("a password the connection states", () => {
  test("is the one sent", async () => {
    await openFailure({ connectionString: `postgresql://studio:stated@${DB_HOST}:${port}/app` });

    expect(received.map(({ password }) => password)).toEqual(["stated"]);
  });
});

describe("a connection that states no user", () => {
  for (const [form, connection, refusal] of [
    ["on fields", () => ({ host: DB_HOST, port, database: "app" }), POSTGRES_NO_USER],
    [
      "by its connection string",
      () => ({ connectionString: `postgresql://${DB_HOST}:${port}/app`, user: "beside" }),
      POSTGRES_STRING_NO_USER,
    ],
  ] as const) {
    test(`${form} is refused before anything is dialled`, async () => {
      const { failure, egress } = await openFailure(connection());

      expect(failure).toBeInstanceOf(DatabaseConfigError);
      expect((failure as Error).message).toBe(refusal);
      expect(egress.asked).toEqual([]);
      expect(received).toEqual([]);
    });
  }

  test("the refusal says where the user is stated, for each shape of connection", () => {
    expect(POSTGRES_NO_USER).toBe(
      "This PostgreSQL connection states no user. Enter the user in the connection's User field.",
    );
    expect(POSTGRES_STRING_NO_USER).toBe(
      "This PostgreSQL connection string names no user. A connection string is read on its own, so name the user " +
        "in it, as postgresql://user@host/database.",
    );
  });
});

describe("a connection string that names no host", () => {
  test("is refused before anything is dialled", async () => {
    const { failure, egress } = await openFailure({ connectionString: "postgresql://studio@/app" });

    expect(failure).toBeInstanceOf(DatabaseConfigError);
    expect((failure as Error).message).toBe(POSTGRES_NO_HOST);
    expect(POSTGRES_NO_HOST).toBe("This PostgreSQL connection string names no host. Name the server's host in it.");
    expect(egress.asked).toEqual([]);
  });
});

describe("what the connection does not state otherwise", () => {
  test("a connection string with no port is handed 5432", () => {
    const ctx = openContext({ connectionString: `postgresql://studio@${DB_HOST}/app` });
    const endpoint = readEndpoint(ctx.connection);
    const config = postgresPoolConfig({
      ctx,
      endpoint,
      database: endpoint.database,
      lookupOf: () => {
        throw new Error("not dialled");
      },
    });

    expect(config.port).toBe(5432);
  });

  test("a connection string with no database opens the database named after its user", async () => {
    await openFailure({ connectionString: `postgresql://studio@${DB_HOST}:${port}` });

    expect(received[0]?.startup?.database).toBe("studio");
  });

  test("a connection that states no TLS mode opens without TLS", async () => {
    await openFailure({ host: DB_HOST, port, user: "studio", database: "app" });
    await openFailure({ connectionString: `postgresql://studio@${DB_HOST}:${port}/app` });

    expect(received.map(({ sslRequest }) => sslRequest)).toEqual([false, false]);
  });
});
