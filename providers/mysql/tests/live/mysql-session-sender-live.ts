/**
 * Live MySQL and MariaDB check: the sessions panel names who a running statement's comment says sent it, and lists the
 * statement without that comment.
 *
 * The integration tests answer PROCESSLIST with rows a test writes down. This script holds statements open on a real
 * MySQL and then a real MariaDB and asks the package's served record for the panel, since only the server decides how
 * much of a statement it keeps, under which command it lists a prepared one, and whether it takes the statement the
 * package asks with. It holds a comment in front, at the end, behind 60,000 characters and in a prepared statement, one
 * that names nobody and one behind 70,000 characters, which is more than the server keeps, and leaves a connection idle
 * after a marked statement.
 *
 * It is NOT in `bun scripts/run-tests.ts`: the runner excludes `tests/live/` by name (`EXCLUDED` in
 * `scripts/runner/discover.ts`).
 * It needs Docker and nothing else, from providers/mysql:
 *
 *   bun run live:session-sender
 *
 * Each container publishes on a loopback port Docker picks, runs under `--memory 1g` and `--cpus 1`, one after the
 * other, and its name carries a per-run suffix. `LIBREDB_LIVE_MYSQL_CONTAINER_PREFIX` replaces the name's prefix for a
 * local run. The password is drawn for each run.
 */
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { type ActiveSessionDetails, type CallContext, defineProvider, envReader } from "@libredb/provider-sdk/calls";
import { serve } from "@libredb/provider-sdk/testing";
import mysql from "mysql2/promise";
import manifest from "../../libredb-provider.json" with { type: "json" };
import { MYSQL_FUNCTIONS } from "../../src/overlay";
import { mysqlProviderImpl } from "../../src/provider";
import { openContext, recordingEgress } from "../helpers/open-context";

const IMAGES = ["mysql:8.4", "mariadb:11.8"] as const;
const PREFIX = process.env.LIBREDB_LIVE_MYSQL_CONTAINER_PREFIX ?? "libredb-live-session-sender-mysql";
const DATABASE = "app";
const secret = `my-${randomBytes(12).toString("hex")}`;
/** How long each statement is held, in seconds. */
const HOLD_SECONDS = 4;

const MARK = "/*application='shop',route='%2Forders%2F%3Aid'*/";
const SHOP = "shop, /orders/:id, 2 tags";

interface Held {
  readonly text: string;
  readonly prepared?: true;
  /** Ends before the panel is read, so its session is idle. */
  readonly ended?: true;
  /** What the panel lists: the command, the card, the statement and the sender. */
  readonly listed: readonly [string, string, string, string];
}

const held = (n: number, more = "") => `select ${n}, sleep(${HOLD_SECONDS})${more}`;
const long = (n: number, length: number) => held(n, `, '${"x".repeat(length)}'`);
const STATEMENTS: readonly Held[] = [
  { text: `${held(1)} ${MARK}`, listed: ["Query", "active", held(1), SHOP] },
  { text: `${MARK} ${held(2)}`, listed: ["Query", "active", held(2), SHOP] },
  { text: `${held(3)} ${MARK}`, prepared: true, listed: ["Execute", "active", held(3), SHOP] },
  { text: `${long(4, 60_000)} ${MARK}`, listed: ["Query", "active", long(4, 60_000).slice(0, 500), SHOP] },
  { text: `${held(5)} /* by hand */`, listed: ["Query", "active", `${held(5)} /* by hand */`, "none"] },
  { text: `${long(6, 70_000)} ${MARK}`, listed: ["Query", "active", long(6, 70_000).slice(0, 500), "none"] },
  { text: `select 7 ${MARK}`, ended: true, listed: ["Sleep", "idle", "", "none"] },
];

function docker(args: string[]): string {
  return execFileSync("docker", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** The host port Docker published for the container's 3306, from `docker port`'s `127.0.0.1:49153`. */
function publishedPort(container: string): number {
  const binding = docker(["port", container, "3306/tcp"]).trim().split("\n")[0] ?? "";
  const port = Number(binding.slice(binding.lastIndexOf(":") + 1));
  if (!Number.isInteger(port) || port <= 0) throw new Error(`Docker published no port for ${container}: "${binding}"`);
  return port;
}

const address = (port: number) => ({ host: "127.0.0.1", port, user: "root", password: secret, database: DATABASE });

/** A connection of the check's own, once the server listens: the image runs its setup on a server without a port. */
async function connected(port: number): Promise<mysql.Connection> {
  let lastError: unknown;
  for (let i = 0; i < 90; i++) {
    try {
      // MySQL's default sign-in asks for the server's key first where the connection has no TLS.
      // oxlint-disable-next-line no-await-in-loop -- the server is polled until it accepts a connection.
      return await mysql.createConnection({ ...address(port), allowPublicKeyRetrieval: true });
    } catch (error) {
      lastError = error;
      // oxlint-disable-next-line no-await-in-loop -- as above.
      await sleep(1000);
    }
  }
  throw new Error(`the server did not accept a connection: ${lastError}`);
}

function start(image: string, container: string): number {
  const environment = ["MYSQL", "MARIADB"].flatMap((name) => [
    "-e",
    `${name}_ROOT_PASSWORD=${secret}`,
    "-e",
    `${name}_DATABASE=${DATABASE}`,
  ]);
  docker([
    ...["run", "-d", "--rm", "--name", container, "--memory", "1g", "--cpus", "1", ...environment],
    ...["-p", "127.0.0.1::3306", image],
  ]);
  return publishedPort(container);
}

/** The session as `Held.listed` writes it. */
function listedAs(row: ActiveSessionDetails): readonly [string, string, string, string] {
  const sender = "sender" in row ? `${row.sender?.name}, ${row.sender?.part}, ${row.sender?.tags.length} tags` : "none";
  return [row.state, String(row.activity), row.query, sender];
}

function callContext(): CallContext {
  return {
    deadline: Date.now() + 60_000,
    signal: AbortSignal.timeout(60_000),
    env: envReader([], () => undefined),
    socketEgress: recordingEgress(),
  };
}

async function checks(port: number): Promise<void> {
  const provider = serve(defineProvider(manifest, mysqlProviderImpl(), MYSQL_FUNCTIONS));
  const clients: mysql.Connection[] = [];
  const { handle } = await provider.open(openContext(address(port), { tls: { mode: "require" } }));
  try {
    for (const _ of STATEMENTS) {
      // oxlint-disable-next-line no-await-in-loop -- one connection after another.
      clients.push(await connected(port));
    }
    const pids = clients.map((client) => client.threadId);
    const sent = STATEMENTS.map(({ text, prepared }, index) =>
      prepared ? clients[index]?.execute(text) : clients[index]?.query(text),
    );
    await Promise.all(STATEMENTS.map(({ ended }, index) => (ended ? sent[index] : undefined)));
    await sleep(1000);

    const answer = (await provider.monitoring?.panel?.(
      handle,
      { panel: "activeSessions", limit: 50 },
      callContext(),
    )) as { activeSessions: readonly ActiveSessionDetails[] };
    const byPid = new Map(answer.activeSessions.map((row) => [row.pid, row]));
    for (const [index, { listed }] of STATEMENTS.entries()) {
      const row = byPid.get(pids[index] ?? -1);
      const seen = JSON.stringify(row === undefined ? "no row" : listedAs(row));
      if (seen !== JSON.stringify(listed))
        throw new Error(`statement ${index + 1}: ${seen}, not ${JSON.stringify(listed)}`);
      console.log(`ok statement ${index + 1}: ${listed[0]}, ${listed[1]}, sender ${listed[3]}`);
    }
    await Promise.all(sent);
  } finally {
    await Promise.all(clients.map((client) => client.end()));
    await provider.close(handle, callContext());
  }
}

async function checkImage(image: string): Promise<void> {
  const container = `${PREFIX}-${randomBytes(4).toString("hex")}`;
  try {
    const port = start(image, container);
    console.log(`${image} container ${container} started on 127.0.0.1:${port}`);
    await (await connected(port)).end();
    await checks(port);
    console.log(`PASS live session-sender check on ${image}`);
  } catch (error) {
    console.error(`FAIL live session-sender check on ${image}`);
    console.error(error);
    // exitCode, not process.exit(1): exit would skip the finally below and leave the container running.
    process.exitCode = 1;
  } finally {
    try {
      docker(["rm", "-fv", container]);
    } catch {
      // Container may not exist or may already have been removed.
    }
  }
}

for (const image of IMAGES) {
  // oxlint-disable-next-line no-await-in-loop -- one server at a time.
  await checkImage(image);
}
