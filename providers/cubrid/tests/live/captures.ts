/**
 * Writes the answers the package's tests replay: what a server sent to the package's own reads of its catalog, as it
 * came over the wire, by the text that was asked. Each file is of one release. Nothing in them is changed.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { type AddressInfo, connect, createServer, type Socket } from "node:net";
import { join } from "node:path";
import type { CubridError } from "../../src/errors";
import { opened, type Opened } from "../helpers/served";
import { type Answers, askedWith, readRequest, type ReceivedRequest } from "../helpers/wire";
import { OWNER } from "./seed";
import type { LiveServer } from "./server";

const DIRECTORY = join(import.meta.dir, "..", "fixtures");
/** What comes before the first framed message: the greeting and its answer, and the sign-in without a header. */
const GREETING_BYTES = 10;
const GREETED_BYTES = 4;
const SIGN_IN_BYTES = 628;

/** Passes each connection on to `port`, and files the answers by what was asked. */
function recorder(port: number, answers: Answers) {
  return createServer((client: Socket) => {
    const server = connect(port, "127.0.0.1");
    const asked: ReceivedRequest[] = [];
    let sent: Buffer = Buffer.alloc(0);
    let came: Buffer = Buffer.alloc(0);
    let [skipSent, skipCame] = [GREETING_BYTES + SIGN_IN_BYTES, GREETED_BYTES];
    let signedIn = false;
    let current: string[] = [];
    client.on("data", (chunk: Buffer) => {
      server.write(chunk);
      sent = Buffer.concat([sent, chunk]);
      const skipped = Math.min(skipSent, sent.length);
      [skipSent, sent] = [skipSent - skipped, sent.subarray(skipped)];
      if (skipSent > 0) return;
      for (let read = readRequest(sent); read !== undefined; read = readRequest(sent)) {
        asked.push(read.request);
        sent = read.rest;
      }
    });
    server.on("data", (chunk: Buffer) => {
      came = Buffer.concat([came, chunk]);
      const skipped = Math.min(skipCame, came.length);
      [skipCame, came] = [skipCame - skipped, came.subarray(skipped)];
      if (skipCame > 0) return void client.write(chunk);
      while (came.length >= 8 && came.length >= 8 + came.readInt32BE()) {
        const end = 8 + came.readInt32BE();
        const body = came.subarray(8, end).toString("hex");
        came = came.subarray(end);
        if (signedIn) file(asked.shift() as ReceivedRequest, body);
        else signedIn = true;
      }
      client.write(chunk);
    });
    function file(request: ReceivedRequest, body: string): void {
      const text = askedWith(request);
      if (text !== undefined) {
        current = [];
        answers[text] = current;
      }
      if (text !== undefined || request.fn === 3 || request.fn === 8) current.push(body);
    }
    for (const [one, other] of [
      [client, server],
      [server, client],
    ] as const) {
      one.on("error", () => {});
      one.on("close", () => other.destroy());
    }
  });
}

export const KINDS = ["table", "view", "procedure", "function", "serial", "synonym", "trigger"];

/** Every read of the catalog the tests ask for, by a member of DBA and by a user who may read one table. */
async function readAll(on: Opened): Promise<void> {
  const quietly = (work: Promise<unknown>): Promise<unknown> => work.catch(() => {});
  await on.tree({ action: "containers" });
  await on.tree({ action: "count", container: [OWNER] });
  for (const kind of KINDS) {
    // oxlint-disable-next-line no-await-in-loop -- one read follows another on the one connection.
    const { objects } = await on.tree({ action: "list", container: [OWNER], kind });
    for (const { path } of objects) {
      // oxlint-disable-next-line no-await-in-loop -- one read follows another on the one connection.
      await quietly(on.tree({ action: "describe", path, kind }));
      // oxlint-disable-next-line no-await-in-loop -- one read follows another on the one connection.
      await quietly(on.source(path, kind));
    }
  }
  await on.tree({ action: "describeMany", container: [OWNER], kind: "table" });
  await on.tree({ action: "describeMany", container: [OWNER], kind: "view", limit: 1 });
  await quietly(on.tree({ action: "describe", path: [OWNER, "nope"], kind: "table" }));
  await quietly(on.source([OWNER, "nope"], "table"));
  await quietly(on.source([OWNER, "nope"], "serial"));
  // A user who may read one table asks for others by their names.
  await quietly(on.source([OWNER, "orders"], "table"));
  await quietly(on.source([OWNER, "v_big"], "view"));
  await quietly(on.source([OWNER, "t_ins"], "trigger"));
  await on.health();
  await on.panel({ panel: "overview" });
  await on.panel({ panel: "tables", schema: OWNER });
  await quietly(on.panel({ panel: "activeSessions", limit: 10 }));
}

/** Faults anybody makes in a statement, and what a user without the right asks for, as the server words each. */
const FAULTS = [
  "SELECT * FROM shop.nothing_here",
  "SELECT missing FROM shop.customer",
  "SELECT nobody.id FROM shop.customer",
  "SELECT id FROM shop.customer, shop.orders",
  "SELECT id, COUNT(*) FROM shop.customer GROUP BY name HAVING missing > 1",
  "SELECT MADE_UP(1)",
  "SELECT 1 / 0",
  "SELECT CAST('abc' AS INTEGER)",
  "SELECT CAST('2026-13-45' AS DATE)",
  "SELECT DATE'2026-02-30'",
  "SELECT CAST(99999999999 AS INTEGER)",
  "SELECT CASE WHEN NULL THEN 1 ELSE 2 END",
  "SELECT (SELECT id FROM shop.orders)",
  "SELECT id FROM shop.customer UNION SELECT id, line FROM shop.orders",
  "SELECT id FROM shop.customer ORDER BY 7",
  "SELECT 1 LIMIT 1",
  "SELECT FROM shop.customer",
  "SELECT 'open",
  "SELEC 1",
  "INSERT INTO shop.customer (id, name) VALUES (1, 'again')",
  "INSERT INTO shop.customer (name) VALUES (NULL)",
  "INSERT INTO shop.customer (name, mail) VALUES ('Eve', 'a@example.org')",
  "INSERT INTO shop.customer (name, k) VALUES ('Eve', 'neither')",
  "INSERT INTO shop.customer (id, name) VALUES (9)",
  "INSERT INTO shop.orders (id, line, cust) VALUES (9, 9, 999)",
  "INSERT INTO shop.v_missing VALUES (1)",
  "UPDATE shop.customer SET missing = 1",
  "UPDATE shop.orders SET amount = 'much'",
  "CREATE TABLE shop.customer (id INT)",
  "CREATE TABLE shop.twice (id INT, id INT)",
  "CREATE TABLE shop.typed (id WHATEVER)",
  "CREATE VIEW shop.v_big AS SELECT 1 AS one",
  "CREATE UNIQUE INDEX i_cust ON shop.orders (id)",
  "CREATE INDEX i_amount ON shop.orders (amount DESC, cust)",
  "CREATE SERIAL shop.s_no",
  "CREATE USER clerk",
  "ALTER TABLE shop.customer ADD COLUMN name INT",
  "ALTER TABLE shop.customer DROP COLUMN missing",
  "DROP TABLE shop.nothing_here",
  "DROP VIEW shop.nothing_here",
  "DROP INDEX i_missing ON shop.orders",
  "DROP SERIAL shop.nothing_here",
  "DROP TRIGGER shop.nothing_here",
  "GRANT SELECT ON shop.customer TO nobody_here",
  "SELECT shop.nothing_here.NEXT_VALUE",
  "SET SYSTEM PARAMETERS 'nothing_here=1'",
  "SHOW HEAP HEADER OF shop.nothing_here",
];
const WITHOUT_RIGHT = [
  "SELECT * FROM shop.orders",
  "DELETE FROM shop.customer",
  "DROP TABLE shop.customer",
  "CREATE USER another",
  "SHOW PAGE BUFFER STATUS",
];

/** What each of `statements` is refused with. Nothing that ran is kept. */
async function faultsOf(on: Opened, statements: readonly string[]): Promise<unknown[]> {
  const faults: unknown[] = [];
  for (const statement of statements) {
    // oxlint-disable-next-line no-await-in-loop -- one statement follows another on the one connection.
    const refused = await on.execute(statement).then(
      () => undefined,
      (error: unknown) => error as { cause: CubridError },
    );
    if (refused === undefined) throw new Error(`${statement} was not refused`);
    const { kind, facts, message } = refused.cause;
    faults.push({ statement, kind, code: Number(facts.engineCode), words: message });
  }
  return faults;
}

export async function capture({ release, port, database, passwords }: LiveServer): Promise<void> {
  const answers: Record<"dba" | "clerk", Answers> = { dba: {}, clerk: {} };
  const faults: unknown[] = [];
  for (const [user, password] of [
    ["dba", ""],
    ["clerk", passwords.clerk],
  ] as const) {
    const proxy = recorder(port, answers[user]);
    // oxlint-disable-next-line no-await-in-loop -- one user follows another.
    await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
    const connection = { database, user, password };
    // oxlint-disable-next-line no-await-in-loop -- one user follows another.
    const on = await opened((proxy.address() as AddressInfo).port, { connection });
    // oxlint-disable-next-line no-await-in-loop -- one user follows another.
    await readAll(on).finally(() => on.close());
    proxy.close();
    // oxlint-disable-next-line no-await-in-loop -- one user follows another.
    const plain = await opened(port, { connection });
    // oxlint-disable-next-line no-await-in-loop -- one user follows another.
    faults.push(...(await faultsOf(plain, user === "dba" ? FAULTS : WITHOUT_RIGHT).finally(() => plain.close())));
  }
  mkdirSync(DIRECTORY, { recursive: true });
  writeFileSync(join(DIRECTORY, `catalog-${release}.json`), `${JSON.stringify(answers, undefined, 2)}\n`);
  writeFileSync(join(DIRECTORY, `faults-${release}.json`), `${JSON.stringify(faults, undefined, 2)}\n`);
}
