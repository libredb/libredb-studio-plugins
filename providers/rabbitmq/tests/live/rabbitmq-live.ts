/**
 * Live check of a built Studio serving this package over its HTTP routes, against a RabbitMQ broker the package's seed
 * filled (tests/fixtures/docker/README.md): does every editor surface answer over Studio's routes what the broker
 * holds, does Test Connection say what the broker lets the user read, does nothing Studio does but an allowed peek
 * take a message from any classic or quorum queue, and does nothing leave a connection behind?
 *
 * WHY IT CANNOT BE A UNIT TEST. The package's seam guard is syntactic: it proves the AMQP client has no encoder for a
 * take. Only the broker can say that nothing was taken, so this check asks the broker's own counters (the oracle of
 * tests/helpers/rabbitmq-oracle.ts) before and after every surface, and proves the oracle can see a take with one
 * control take of its own. The replays under tests/fixtures say what the package answered to what a broker sent once;
 * only a running Studio and a running broker say what the routes answer today.
 *
 * WHAT IT CHECKS, in order: the broker's digest is the one the manifest's compatibility names as tested for its
 * version; the served engine against the manifest; Test Connection as `studio-wide-read` counts the readable classic
 * and quorum queues (with `--plugin=absent`, against a broker without rabbitmq_stream_management, says nothing), with
 * no AMQP port it answers the manifest's caution, and as `studio-reader` it answers no caution; the tree's two virtual
 * hosts, each one's counts, the streams of `/` equal to the seed's in byte order, and each seeded queue's
 * message count; every listed object's Source and
 * every stream's describe; a read of every seeded stream from "first", whose offsets and body sizes are the seed's (a
 * body the broker re-encodes excepted, ./rabbitmq-expected.ts) and whose poison streams end, before 4.4, with the
 * broker's 541 sentence, and st-events read from every other `from` form; a running
 * read stopped through Studio's cancel route; the monitoring panels, whose sessions name the tag they need to a user
 * without it, and health; then, a second after the last read, no
 * classic or quorum queue's take counters moved (with `--dedicated`, the broker-wide ones neither), the control take
 * moved its queue's by exactly one; then two peeks at each seeded queue of `/` that holds a message, on a connection
 * that allows them, show every message in one order and move `queue_get_ack_total` of their own queues alone, a quorum
 * queue being refused before 4.4; four peeks of the most a request may name lose no message of a queue of its own that
 * holds more, with a delivery limit of 1 where it is a quorum queue; and 6 s after the run the broker lists no connection named LibreDB Studio, with a
 * positive control of its own. When the run states that Studio was started with `DB_HTTP_BLOCK_PRIVATE_HOSTS=true`,
 * it checks instead that Test Connection to the broker's private address is refused by that setting, since every other
 * check needs that address reachable.
 *
 * Not carried from Studio's legacy read-only check, which drove the legacy provider's class directly (each is held by
 * the package's own tests over the captures, or probed by hand at the server leg): the consume 403 on a stream
 * `studio-reader`'s pattern does not name, which needs a read the record refuses no differently; the count of AMQP
 * dials the reads made, which Studio's routes do not expose (the counters' comparison reads the reads' effect
 * instead); Studio's version in the AMQP client properties during a read, held by the package's codec test.
 *
 * Studio's routes are a black box here: what each answers is written in ./live-support.ts.
 *
 * SETUP: the broker started and seeded as tests/fixtures/docker/README.md says (`rabbitmq` and `rabbitmq-init`, or the
 * CI step's broker and seed), reachable from Studio and from this check at RABBITMQ_LIVE_HOST; then a built Studio
 * with local auth and custom connections allowed for the admin, and RATE_LIMIT_QUERY_MAX raised to at least 300, so a
 * whole run fits the query bucket. Studio sends a password without TLS only to this machine or through an SSH tunnel,
 * so the host is a loopback address.
 *
 * ENVIRONMENT, none printed:
 *   LIBREDB_LIVE_BASE_URL               Studio's base URL, such as http://127.0.0.1:3000 (required)
 *   LIBREDB_LIVE_ADMIN_EMAIL            Studio's admin's email (required)
 *   LIBREDB_LIVE_ADMIN_PASSWORD         Studio's admin's password (required)
 *   LIBREDB_LIVE_BLOCKS_PRIVATE_HOSTS   `true` when Studio was started with DB_HTTP_BLOCK_PRIVATE_HOSTS=true, else
 *                                       `false`: the run never guesses it (required)
 *   RABBITMQ_LIVE_DIGEST, RABBITMQ_LIVE_ADMIN_PASSWORD and RABBITMQ_LIVE_FIXTURE_PASSWORD (required), and
 *   RABBITMQ_LIVE_HOST, RABBITMQ_LIVE_MANAGEMENT_PORT, RABBITMQ_LIVE_AMQP_PORT, RABBITMQ_LIVE_PROMETHEUS_PORT and
 *   RABBITMQ_LIVE_ADMIN_USER, as tests/helpers/rabbitmq-live.ts reads them for the seed
 *
 * RUN, from packages/provider-rabbitmq:
 *   bun run live:rabbitmq -- [--dedicated] [--plugin=present|absent] [--strict]
 *
 * `--dedicated` says the broker serves this run alone (CI, or a compose broker just started), which makes the
 * broker-wide take counters meaningful too; `--strict`, as CI runs it, fails a run that measured less than it claims:
 * one without `--dedicated`. It takes one message from q-canary, the control, and publishes one there when it is empty;
 * it declares, fills and deletes q-live-peek-deep; every other request is a read. The test runner never collects it: it excludes every `live` directory of a test root
 * by name, and the file is no `*.test.ts`. It exits non-zero when any check fails.
 */
import { setTimeout as sleep } from "node:timers/promises";
import manifest from "../../libredb-provider.json" with { type: "json" };
import {
  cancelWarning,
  conversionAfter,
  conversionNoRowKeyword,
  ownRowsOnly,
  PEEK_OFF,
  PEEK_READ_ONLY,
  peekBehind,
  peekOfQuorum,
  READ_CANCELLED_BEFORE_START,
  readableQueuesCaution,
  REQUEST_NOT_OBJECT,
  SESSIONS_NEED_A_TAG,
} from "../../src/errors";
import { RABBITMQ_PEEK_MAX_ROWS, RABBITMQ_PREFETCH_MAX } from "../../src/limits";
import { basicGetOnce } from "../helpers/rabbitmq-basic-get";
import {
  AdminApi,
  liveTarget,
  RABBITMQ_CONVERTING_DIGESTS,
  RABBITMQ_PINNED_DIGESTS,
  type RabbitMQLiveTarget,
  segment,
} from "../helpers/rabbitmq-live";
import {
  type CounterRows,
  controlMoved,
  globalTakeCounters,
  parseDeliveryMetrics,
  rowDifferences,
  TAKE_COUNTERS,
} from "../helpers/rabbitmq-oracle";
import { TestAmqpConnection, TestPublisher } from "../helpers/rabbitmq-test-amqp091";
import { answered, must, Outcomes, refused, requireEnvironment, servedEngine, Studio } from "./live-support";
import { deliveredBodyBytes } from "./rabbitmq-expected";
import {
  RABBITMQ_FIXTURE_VHOSTS,
  RABBITMQ_SEED_BINDINGS,
  RABBITMQ_SEED_EXCHANGES,
  RABBITMQ_SEED_TABLE,
} from "./rabbitmq-seed";

const argv = process.argv.slice(2);
const STRICT = argv.includes("--strict");
const DEDICATED = argv.includes("--dedicated");
const PLUGIN = argv.find((arg) => arg.startsWith("--plugin="))?.slice("--plugin=".length) ?? "present";
if (PLUGIN !== "present" && PLUGIN !== "absent")
  throw new Error("--plugin takes present or absent, and nothing was sent");

const env = requireEnvironment([
  "LIBREDB_LIVE_BASE_URL",
  "LIBREDB_LIVE_ADMIN_EMAIL",
  "LIBREDB_LIVE_ADMIN_PASSWORD",
  "LIBREDB_LIVE_BLOCKS_PRIVATE_HOSTS",
]);
if (!["true", "false"].includes(env.LIBREDB_LIVE_BLOCKS_PRIVATE_HOSTS)) {
  throw new Error("LIBREDB_LIVE_BLOCKS_PRIVATE_HOSTS must be true or false, and nothing was sent");
}
const BLOCKS_PRIVATE_HOSTS = env.LIBREDB_LIVE_BLOCKS_PRIVATE_HOSTS === "true";
const TARGET: RabbitMQLiveTarget = liveTarget();

const ENGINE = manifest.engines[0];
const COMPATIBILITY = manifest.compatibility[0];
const CANARY = "q-canary";
/** A queue of more messages than a peek may ask for, which the run declares and deletes. */
const DEEP = "q-live-peek-deep";
/** The name the package's AMQP client gives every connection it opens (`connection_name` in src/amqp/codec.ts). */
const STUDIO_CONNECTION_NAME = "LibreDB Studio";
const RUN = `live-${crypto.randomUUID().slice(0, 8)}`;
/**
 * How long after sending a read from "next" each attempt of the cancel check sends its first cancel. The read's consume
 * starts after the AMQP round trips of its open, channel and consume, a time Studio's routes do not expose: about 50 ms
 * on a broker beside Studio (a cancel sent then stopped it running, on the legacy provider and on this package alike,
 * at the server leg of #2912), but more than 250 ms on a loaded CI runner, where the first cancel stopped the read
 * before it started. A cancel that lands before the consume starts ends the attempt with Studio's 499, so the next
 * attempt waits longer; once the consume runs, the read waits 1 s for a message before its idle stop, so with steps of
 * 250 ms one attempt sends its first cancel inside that second, for a consume that starts within the last delay.
 */
const CANCEL_AFTER_MS: readonly number[] = [250, 500, 750, 1_000, 1_250, 1_500];

const outcomes = new Outcomes([env.LIBREDB_LIVE_ADMIN_PASSWORD, TARGET.adminPassword, TARGET.fixturePassword]);
const check = outcomes.check.bind(outcomes);

type Row = Record<string, unknown>;

interface Page {
  readonly rows: Row[];
  readonly fields: string[];
  readonly warnings?: readonly (string | { readonly message?: string })[];
}

const notices = (warnings: Page["warnings"]): string[] =>
  (warnings ?? []).map((one) => (typeof one === "string" ? one : (one.message ?? "")));

/** An inline connection as the connection form sends one, as `user`, with the AMQP port unless `amqp` is false. */
function connection(name: string, user: string, amqp = true): Row {
  return {
    id: `live-rabbitmq-${RUN}-${name}`,
    name: `rabbitmq live check (${name})`,
    type: "rabbitmq",
    host: TARGET.host,
    port: TARGET.managementPort,
    ...(amqp ? { amqpPort: String(TARGET.amqpPort) } : {}),
    user,
    password: TARGET.fixturePassword,
  };
}

const WIDE = connection("wide", "studio-wide-read");
const READER = connection("reader", "studio-reader");
const BROWSE_ONLY = connection("browse-only", "studio-wide-read", false);
/** The broker's administrator, for what the broker shows to a user with its tag alone. */
const ADMIN = { ...connection("admin", TARGET.adminUser), password: TARGET.adminPassword };
/** One that allows the peek, and one that would but for its read-only mode. */
const PEEKER: Row = { ...connection("peeker", "studio-wide-read", false), brokerOperations: "peek" };
const PEEKER_READ_ONLY: Row = { ...PEEKER, id: `${String(PEEKER.id)}-read-only`, readOnly: true };

/** Names in byte order, the order the management API sorts them in. */
const byteOrder = (names: readonly string[]): string[] =>
  [...names].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));

const readRequest = (vhost: string, stream: string, from: string, limit: number): string =>
  `{"vhost": ${JSON.stringify(vhost)}, "stream": ${JSON.stringify(stream)}, "from": ${from}, "limit": ${limit}}`;

const peekRequest = (queue: string, limit: number): string => JSON.stringify({ vhost: "/", queue, peek: true, limit });

async function scrape(): Promise<Record<string, CounterRows>> {
  const out: Record<string, CounterRows> = {};
  for (const vhost of RABBITMQ_FIXTURE_VHOSTS) {
    // oxlint-disable-next-line no-await-in-loop -- one vhost at a time, in order
    const response = await fetch(
      `http://${TARGET.host}:${TARGET.prometheusPort}/metrics/detailed?family=queue_delivery_metrics&vhost=${segment(vhost)}`,
      { signal: AbortSignal.timeout(30_000) },
    );
    if (response.status !== 200)
      throw new Error(`The oracle is broken: /metrics/detailed answered ${response.status}.`);
    // oxlint-disable-next-line no-await-in-loop -- one vhost at a time, in order
    out[vhost] = parseDeliveryMetrics(await response.text(), vhost);
  }
  return out;
}

async function globals(): Promise<Readonly<Record<string, number>>> {
  const response = await fetch(`http://${TARGET.host}:${TARGET.prometheusPort}/metrics`, {
    signal: AbortSignal.timeout(30_000),
  });
  return globalTakeCounters(await response.text());
}

async function studioConnections(admin: AdminApi): Promise<number> {
  const listed = await admin.json<{ client_properties?: { connection_name?: string } }[]>(
    "/api/connections?columns=client_properties",
  );
  return listed.filter((entry) => entry.client_properties?.connection_name === STUDIO_CONNECTION_NAME).length;
}

async function main(): Promise<void> {
  console.log(`RabbitMQ live HTTP check of ${env.LIBREDB_LIVE_BASE_URL}`);

  await check("the broker runs the image the manifest names as tested for its version", () => {
    const version = RABBITMQ_PINNED_DIGESTS[TARGET.digest];
    const tested = COMPATIBILITY?.tested.find((entry) => entry.version === version);
    must(tested !== undefined, `the manifest names no tested ${String(version)}`);
    must(tested.image.digest === TARGET.digest, `RABBITMQ_LIVE_DIGEST is not the manifest's ${String(version)} digest`);
    return `${tested.image.repository} ${version} at ${TARGET.digest}`;
  });

  const studio = await Studio.signIn(
    env.LIBREDB_LIVE_BASE_URL,
    env.LIBREDB_LIVE_ADMIN_EMAIL,
    env.LIBREDB_LIVE_ADMIN_PASSWORD,
  );
  const testConnection = (target: Row) => studio.post("/api/db/test-connection", { connection: target });
  /** A Test Connection that must succeed, answered with its cautions. */
  const cautions = async (target: Row): Promise<string[]> => {
    const answer = answered<{ success: boolean; message: string; warnings?: Page["warnings"] }>(
      "POST /api/db/test-connection",
      await testConnection(target),
    );
    must(answer.success, `the test answered ${answer.message}`);
    return notices(answer.warnings);
  };

  await check("the served engine matches the manifest", () =>
    servedEngine(studio, {
      id: ENGINE.id,
      objectKinds: ENGINE.objects.objectKinds.map((kind) => kind.id),
      monitoring: ENGINE.facets.monitoring,
    }),
  );

  if (BLOCKS_PRIVATE_HOSTS) {
    await check(
      "Test Connection to the broker's private address is refused by DB_HTTP_BLOCK_PRIVATE_HOSTS",
      async () => {
        const failure = refused("POST /api/db/test-connection", await testConnection(WIDE));
        must(failure.error.includes("DB_HTTP_BLOCK_PRIVATE_HOSTS"), `${failure.kind}: ${failure.error}`);
        return `${failure.status} ${failure.kind}: ${failure.error}`;
      },
    );
    outcomes.finish(`${env.LIBREDB_LIVE_BASE_URL}, which blocks private hosts, so no other check ran`);
    return;
  }

  const admin = new AdminApi(TARGET);
  const amqpAdmin = {
    host: TARGET.host,
    port: TARGET.amqpPort,
    vhost: "/",
    username: TARGET.adminUser,
    password: TARGET.adminPassword,
  };
  const scraped = await scrape();
  await check("the queue_delivery_metrics family is present", () => Object.keys(scraped).join(", "));
  const canary = await admin.json<{ messages?: number }>(`/api/queues/%2F/${CANARY}?columns=messages`);
  if ((canary.messages ?? 0) === 0) {
    const publisher = await TestPublisher.open(amqpAdmin);
    await publisher.publish("", CANARY, new TextEncoder().encode("canary"));
    await publisher.close();
  }
  const guarded: Record<string, string[]> = {};
  for (const vhost of RABBITMQ_FIXTURE_VHOSTS) {
    // oxlint-disable-next-line no-await-in-loop -- one vhost at a time, in order
    const queues = await admin.json<{ name: string; type: string }[]>(
      `/api/queues/${segment(vhost)}?columns=name,type`,
    );
    guarded[vhost] = queues
      .filter((queue) => queue.type === "classic" || queue.type === "quorum")
      .map((queue) => queue.name)
      .filter((name) => name !== CANARY);
  }
  const before = await scrape();
  const globalBefore = DEDICATED ? await globals() : {};

  /** One read on `target`, answered as a page or as the refusal Studio's route answered. */
  const query = (target: Row, sql: string, queryId?: string) =>
    studio.post("/api/db/query", { connection: target, sql, ...(queryId === undefined ? {} : { queryId }) });
  const read = async (sql: string): Promise<Page> => answered<Page>("POST /api/db/query", await query(WIDE, sql));
  const ask = (target: Row, sql: string) =>
    studio.post("/api/db/query", { connection: target, sql, confirmation: "ask" });
  /** One peek on `target`: asked first, which Studio answers with a confirmation, then run with its token. */
  const peek = async (target: Row, sql: string) => {
    const asked = await ask(target, sql);
    must(asked.status === 428, `the peek asked for a confirmation answered ${asked.status}`);
    const token = (asked.body as { confirmation?: { token?: string } }).confirmation?.token;
    must(typeof token === "string", "no confirmation token in the 428");
    return studio.post("/api/db/query", { connection: target, sql, confirmation: { token } });
  };

  const opened: Row[] = [WIDE, READER, BROWSE_ONLY, PEEKER_READ_ONLY, ADMIN];
  try {
    if (PLUGIN === "present") {
      await check("Test Connection as studio-wide-read counts the readable classic and quorum queues", async () => {
        const said = await cautions(WIDE);
        const readable = RABBITMQ_SEED_TABLE.filter((q) => q.type !== "stream");
        const expected = readableQueuesCaution(readable.length, new Set(readable.map((q) => q.vhost)).size, true);
        must(said.includes(expected), said.join(" | "));
        return said.join(" | ");
      });
    } else {
      await check("Test Connection without the plugin says nothing of readable queues", async () => {
        const said = await cautions(WIDE);
        must(
          said.every((message) => !message.includes("classic or quorum queue")),
          said.join(" | "),
        );
        return said.join(" | ") || "no caution";
      });
    }
    await check("Test Connection with no AMQP port answers the manifest's caution", async () => {
      const said = await cautions(BROWSE_ONLY);
      const sentence = ENGINE.cautions.find((caution) => caution.id === "amqp-port-empty")?.sentence ?? "";
      must(sentence !== "" && said.includes(sentence), said.join(" | "));
      return sentence;
    });
    await check("Test Connection as studio-reader answers no caution", async () => {
      const said = await cautions(READER);
      must(said.length === 0, said.join(" | "));
      return "no caution";
    });

    await check("the tree lists both fixture virtual hosts and counts each", async () => {
      const containers = answered<{ name: string }[]>(
        "POST /api/db/objects/containers",
        await studio.post("/api/db/objects/containers", { connection: WIDE }),
      ).map((container) => container.name);
      const missing = RABBITMQ_FIXTURE_VHOSTS.filter((vhost) => !containers.includes(vhost));
      must(missing.length === 0, `no ${missing.join(", ")} among ${containers.join(", ")}`);
      for (const vhost of RABBITMQ_FIXTURE_VHOSTS) {
        answered(
          "POST /api/db/objects/counts",
          await studio.post("/api/db/objects/counts", { connection: WIDE, container: [vhost] }),
        );
      }
      return containers.join(", ");
    });
    await check("the Streams listing of / is the seed's streams of /, in byte order", async () => {
      const listed = answered<{ name: string }[]>(
        "POST /api/db/objects/list",
        await studio.post("/api/db/objects/list", { connection: WIDE, container: ["/"], kind: "stream" }),
      ).map((object) => object.name);
      const seeded = byteOrder(
        RABBITMQ_SEED_TABLE.filter((q) => q.vhost === "/" && q.type === "stream").map((q) => q.name),
      );
      must(
        JSON.stringify(listed) === JSON.stringify(seeded),
        `listed ${listed.join(", ")}; seeded ${seeded.join(", ")}`,
      );
      return `${listed.length} streams`;
    });
    await check("each seeded queue's row holds the seed's message count", async () => {
      // The canary's one message is this script's own, not the seed's.
      const seeded = RABBITMQ_SEED_TABLE.filter((q) => q.type !== "stream" && q.name !== CANARY);
      const expected = seeded.map((q) => `${q.name} ${q.messages.length}`).join(", ");
      // A quorum queue's count reads 0 until the broker's next update, measured 4.2 s after a publish on 4.3.6.
      const end = Date.now() + 15_000;
      for (;;) {
        const counts = new Map<string, number | undefined>();
        for (const vhost of RABBITMQ_FIXTURE_VHOSTS) {
          const listed = answered<{ name: string; rowCount?: number }[]>(
            "POST /api/db/objects/list",
            // oxlint-disable-next-line no-await-in-loop -- the checks run one at a time, in order
            await studio.post("/api/db/objects/list", { connection: WIDE, container: [vhost], kind: "queue" }),
          );
          for (const object of listed) counts.set(`${vhost} ${object.name}`, object.rowCount);
        }
        const said = seeded.map((q) => `${q.name} ${counts.get(`${q.vhost} ${q.name}`)}`).join(", ");
        if (said === expected) return said;
        must(Date.now() < end, `the rows say ${said}; the seed holds ${expected}`);
        // oxlint-disable-next-line no-await-in-loop -- the next try waits its turn
        await sleep(500);
      }
    });
    for (const vhost of RABBITMQ_FIXTURE_VHOSTS) {
      for (const kind of ["stream", "queue", "exchange"]) {
        // oxlint-disable-next-line no-await-in-loop -- the checks run one at a time, in order
        await check(`every ${kind} of ${vhost} has a Source, and every stream a describe`, async () => {
          const listed = answered<{ name: string; path: string[] }[]>(
            "POST /api/db/objects/list",
            await studio.post("/api/db/objects/list", { connection: WIDE, container: [vhost], kind }),
          );
          for (const object of listed) {
            answered(
              `POST /api/db/objects/source ${object.name}`,
              await studio.post("/api/db/objects/source", { connection: WIDE, path: object.path, kind }),
            );
            if (kind === "stream") {
              answered(
                `POST /api/db/objects/describe ${object.name}`,
                await studio.post("/api/db/objects/describe", { connection: WIDE, path: object.path, kind }),
              );
            }
          }
          return `${listed.length} objects`;
        });
      }
    }

    await check("the Summary of each seeded queue counts the seed's messages and no consumer", async () => {
      const said: string[] = [];
      // A quorum queue's figures follow a publish by about 9 s in this answer, measured on 4.2.9, 4.3.6 and 4.4.1.
      const end = Date.now() + 20_000;
      for (const queue of RABBITMQ_SEED_TABLE.filter((q) => q.type !== "stream" && q.name !== CANARY)) {
        for (;;) {
          const source = answered<{ parts: { id: string; text?: string }[] }>(
            `POST /api/db/objects/source ${queue.name}`,
            // oxlint-disable-next-line no-await-in-loop -- the checks run one at a time, in order
            await studio.post("/api/db/objects/source", {
              connection: WIDE,
              path: [queue.vhost, queue.name],
              kind: "queue",
            }),
          );
          const summary = JSON.parse(source.parts.find((each) => each.id === "summary")?.text ?? "{}") as {
            messages?: number;
            consumers?: number;
          };
          if (summary.messages === queue.messages.length && summary.consumers === 0) break;
          must(
            Date.now() < end,
            `${queue.name} says ${summary.messages} messages and ${summary.consumers} consumers, seeded ${queue.messages.length}`,
          );
          // oxlint-disable-next-line no-await-in-loop -- the next try waits its turn
          await sleep(500);
        }
        said.push(`${queue.name} ${queue.messages.length}`);
      }
      return said.join(", ");
    });

    for (const queue of RABBITMQ_SEED_TABLE.filter((q) => q.type === "stream")) {
      const request = readRequest(queue.vhost, queue.name, '"first"', 50);
      const poisoned = queue.messages.some((message) => message.note.startsWith("poison"));
      const poison = poisoned && !RABBITMQ_CONVERTING_DIGESTS.has(TARGET.digest);
      // oxlint-disable-next-line no-await-in-loop -- the checks run one at a time, in order
      await check(
        `a read of ${queue.vhost} ${queue.name} from "first" answers the seed's offsets and body sizes`,
        async () => {
          const answer = await query(WIDE, request);
          if (poison) {
            // A poison stream read from "first" ends with the broker's 541: after the rows before it, or before any row.
            const page = answer.status === 200 ? (answer.body as Page) : undefined;
            const rows = page?.rows ?? [];
            const last = rows.length > 0 ? BigInt(String(rows[rows.length - 1]?.offset)) : null;
            const expected =
              last === null
                ? conversionNoRowKeyword('"first"', false, queue.vhost, queue.name)
                : conversionAfter(last, RABBITMQ_PREFETCH_MAX, queue.vhost, queue.name);
            const said = page === undefined ? [refused("POST /api/db/query", answer).error] : notices(page.warnings);
            must(said.includes(expected), said.join(" | "));
            return `${rows.length} rows, then the 541 sentence`;
          }
          const page = answered<Page>("POST /api/db/query", answer);
          for (const row of page.rows) {
            const offset = Number(row.offset);
            const message = queue.messages[offset];
            must(message !== undefined, `offset ${String(row.offset)} is past the seed's ${queue.messages.length}`);
            const expected = deliveredBodyBytes(message);
            if (expected === null) continue;
            must(
              Number(row.payload_bytes) === expected,
              `offset ${offset}: ${String(row.payload_bytes)} bytes, the seed's ${expected}`,
            );
          }
          if (poisoned) {
            // Converted, so the read goes on to the stream's end.
            const said = notices(page.warnings).join(" | ");
            must(page.rows.length === queue.messages.length, `${page.rows.length} of ${queue.messages.length} rows`);
            must(!said.includes("541"), said);
          }
          return `${page.rows.length} rows`;
        },
      );
    }
    for (const from of [
      '"last"',
      '"next"',
      '{"offset": 990}',
      '{"age": "1h"}',
      '{"timestamp": "2000-01-01T00:00:00Z"}',
    ]) {
      // oxlint-disable-next-line no-await-in-loop -- the checks run one at a time, in order
      await check(`a read of st-events from ${from} answers`, async () => {
        const page = await read(readRequest("/", "st-events", from, 50));
        if (from === '{"offset": 990}')
          must(String(page.rows[0]?.offset) === "990", `first offset ${String(page.rows[0]?.offset)}`);
        return `${page.rows.length} rows`;
      });
    }

    await check("a read of the queues lists every virtual host's, fullest first, with the seed's counts", async () => {
      const seeded = RABBITMQ_SEED_TABLE.filter((q) => q.type !== "stream" && q.name !== CANARY);
      const expected = byteOrder(seeded.map((q) => `${q.vhost} ${q.name} ${q.messages.length}`)).join(", ");
      // The listing reads the statistics, as the Summary does.
      const end = Date.now() + 20_000;
      for (;;) {
        // oxlint-disable-next-line no-await-in-loop -- the checks run one at a time, in order
        const { rows } = await read('{"read": "queues", "sort": "messages_ready", "limit": 500}');
        const ready = rows.map((row) => Number(row.messages_ready));
        must(
          ready.every((count, index) => index === 0 || count <= (ready[index - 1] ?? 0)),
          `not fullest first: ${ready.join(", ")}`,
        );
        const queues = rows.filter((row) => row.type !== "stream" && row.name !== CANARY);
        const said = byteOrder(queues.map((row) => `${row.vhost} ${row.name} ${row.messages}`)).join(", ");
        if (said === expected) return `${rows.length} rows; ${said}`;
        must(Date.now() < end, `the rows say ${said}; the seed holds ${expected}`);
        // oxlint-disable-next-line no-await-in-loop -- the next try waits its turn
        await sleep(500);
      }
    });
    await check("a read of the queues by a part of a name answers the names that hold it, in any case", async () => {
      const { rows } = await read('{"read": "queues", "vhost": "/", "name": "ST-INVOICES"}');
      const listed = rows.map((row) => String(row.name));
      const matching = RABBITMQ_SEED_TABLE.filter((q) => q.vhost === "/" && q.name.includes("st-invoices"));
      must(
        JSON.stringify(byteOrder(listed)) === JSON.stringify(byteOrder(matching.map((q) => q.name))),
        `listed ${listed.join(", ")}`,
      );
      return listed.join(", ");
    });
    await check("the reads of the exchanges and the bindings answer the seed's", async () => {
      const exchanges = (await read('{"read": "exchanges", "vhost": "/", "limit": 500}')).rows;
      for (const seeded of RABBITMQ_SEED_EXCHANGES.filter((exchange) => exchange.vhost === "/")) {
        const row = exchanges.find((one) => one.name === seeded.name);
        must(row?.type === seeded.type, `${seeded.name} is ${String(row?.type)}, the seed's ${seeded.type}`);
      }
      const bindings = (await read('{"read": "bindings", "vhost": "/", "name": "EX-TOPIC"}')).rows;
      const said = byteOrder(bindings.map((row) => `${row.source} ${row.destination} ${row.routing_key}`)).join(", ");
      const expected = byteOrder(
        RABBITMQ_SEED_BINDINGS.filter((one) => one.vhost === "/" && one.source === "ex-topic").map(
          (one) => `${one.source} ${one.destination} ${one.routingKey}`,
        ),
      ).join(", ");
      must(said === expected, `the bindings say ${said}; the seed holds ${expected}`);
      return `${exchanges.length} exchanges; ${said}`;
    });
    await check("a user with no monitoring tag is told what the broker leaves out, and refused the nodes", async () => {
      for (const kind of ["consumers", "connections", "channels"]) {
        // oxlint-disable-next-line no-await-in-loop -- the checks run one at a time, in order
        const said = notices((await read(JSON.stringify({ read: kind }))).warnings);
        must(said.includes(ownRowsOnly(kind)), `${kind}: ${said.join(" | ")}`);
      }
      const { error } = refused("POST /api/db/query", await query(WIDE, '{"read": "nodes"}'));
      must(error.includes("only to a user with the monitoring or administrator tag"), error);
      return error;
    });

    // Inside the counters' window, so a peek that was sent all the same would move one.
    await check(
      "a peek is refused, not asked about, where Broker operations is off or the mode is read-only",
      async () => {
        // Studio hands the package's confirmation reader the connection, so a peek that cannot run gets its refusal here
        // and no confirmation.
        for (const [target, sentence] of [
          [WIDE, PEEK_OFF],
          [PEEKER_READ_ONLY, PEEK_READ_ONLY],
        ] as const) {
          // oxlint-disable-next-line no-await-in-loop -- one connection at a time, in order
          const { error } = refused("POST /api/db/query", await ask(target, peekRequest("q-classic-orders", 1)));
          must(error === sentence, error);
        }
        return `${PEEK_OFF} | ${PEEK_READ_ONLY}`;
      },
    );
    await check("two peeks in one text are refused by Studio's route for scripts, which would run each", async () => {
      const one = peekRequest("q-classic-orders", 1);
      const both = await studio.post("/api/db/multi-query", { connection: PEEKER, sql: `${one}; ${one}` });
      const { error } = refused("POST /api/db/multi-query", both);
      must(error === REQUEST_NOT_OBJECT, error);
      return error;
    });

    await check(
      "a running read is stopped through Studio's cancel route, with the package's cancel warning",
      async () => {
        // A read from "next" waits for a message that never comes until its idle stop, 1 s after its consume started, so
        // it is running while the cancel is sent. A cancel that reaches the run after it is registered and before its
        // consume starts stops it before it started (499, nothing read), which is Studio's answer for a read that was
        // never running, not this check's case: that attempt is set aside and the next one, a new read, sends its first
        // cancel later (CANCEL_AFTER_MS). Within an attempt the cancel is sent every 100 ms until the run is registered
        // and stopped, or the read has ended. Any other answer is the check's outcome.
        const early: number[] = [];
        for (const [attempt, cancelAfterMs] of CANCEL_AFTER_MS.entries()) {
          const queryId = `${RUN}-cancel-${attempt}`;
          const running = query(WIDE, readRequest("/", "st-events", '"next"', 50), queryId);
          // Set by the read's own answer, so the loop below stops sending once the read has ended.
          const reading = { settled: false };
          void running.then(() => {
            reading.settled = true;
          });
          // oxlint-disable-next-line no-await-in-loop -- each attempt is a new read, after the one before has ended
          await sleep(cancelAfterMs);
          let cancelled = false;
          while (!cancelled && !reading.settled) {
            const answer = answered<{ cancelled: boolean }>(
              "POST /api/db/cancel",
              await studio.post("/api/db/cancel", { connection: WIDE, queryId }),
            );
            cancelled = answer.cancelled;
            // oxlint-disable-next-line no-await-in-loop -- the next try waits its turn
            if (!cancelled) await sleep(100);
          }
          // oxlint-disable-next-line no-await-in-loop -- as above
          const result = await running;
          if (
            cancelled &&
            result.status === 499 &&
            refused("POST /api/db/query", result).error === READ_CANCELLED_BEFORE_START
          ) {
            early.push(cancelAfterMs);
            continue;
          }
          const page = answered<Page>("POST /api/db/query", result);
          must(cancelled, "the read ended before a cancel reached it");
          must(notices(page.warnings).includes(cancelWarning(null)), notices(page.warnings).join(" | "));
          return early.length === 0
            ? cancelWarning(null)
            : `${cancelWarning(null)} (first cancel after ${cancelAfterMs} ms; after ${early.join(", ")} ms it stopped the read before it started)`;
        }
        throw new Error(
          `every first cancel, after ${early.join(", ")} ms, stopped the read before its consume started: ${READ_CANCELLED_BEFORE_START}`,
        );
      },
    );

    interface Monitoring extends Record<string, unknown> {
      readonly errors?: Readonly<Record<string, string>>;
      readonly tables?: readonly { readonly schemaName: string }[];
    }
    const monitoring = async (target: Row, options: Row = {}) =>
      answered<Monitoring>(
        "POST /api/db/monitoring",
        await studio.post("/api/db/monitoring", { connection: target, options }),
      );
    const offered = Object.entries(ENGINE.facets.monitoring)
      .filter(([, state]) => state === "offered")
      .map(([panel]) => panel);
    const without = (answer: Monitoring, panels: readonly string[]) => {
      const missing = panels.filter((panel) => answer[panel] === undefined);
      must(missing.length === 0, `no ${missing.join(", ")}: ${JSON.stringify(answer.errors ?? {})}`);
    };
    await check("every monitoring panel answers the administrator", async () => {
      without(await monitoring(ADMIN), offered);
      return offered.join(", ");
    });
    await check("without the tag the sessions name it, and every other panel answers", async () => {
      const answer = await monitoring(WIDE);
      const sessions = answer.errors?.activeSessions ?? "no error";
      must(sessions.includes(SESSIONS_NEED_A_TAG), sessions);
      without(
        answer,
        offered.filter((panel) => panel !== "activeSessions"),
      );
      return sessions;
    });
    await check("the tables panel lists one virtual host's queues where a schema is named", async () => {
      const { tables = [] } = await monitoring(WIDE, { schemaFilter: "billing" });
      const others = tables.filter(({ schemaName }) => schemaName !== "billing");
      must(tables.length > 0 && others.length === 0, `${tables.length} rows, ${others.length} of another virtual host`);
      return `${tables.length} rows`;
    });
    await check("health answers", async () => {
      const health = answered<Row>("POST /api/db/health", await studio.post("/api/db/health", { connection: WIDE }));
      return Object.keys(health).join(", ");
    });
  } finally {
    for (const target of opened) {
      // oxlint-disable-next-line no-await-in-loop -- each connection is closed in turn
      answered("POST /api/db/disconnect", await studio.post("/api/db/disconnect", { connection: target }));
    }
  }
  await sleep(1000);

  const after = await scrape();
  for (const vhost of RABBITMQ_FIXTURE_VHOSTS) {
    // oxlint-disable-next-line no-await-in-loop -- the checks run one at a time, in order
    await check(`no classic or quorum queue in ${vhost} was taken from (${guarded[vhost]?.length} guarded)`, () => {
      const differences = rowDifferences(guarded[vhost] ?? [], before[vhost] ?? {}, after[vhost] ?? {});
      must(differences.length === 0, differences.join("; "));
      return "no counter moved";
    });
  }
  await check("the broker-wide classic and quorum take counters did not move", async () => {
    if (!DEDICATED) {
      must(!STRICT, "the run is not --dedicated, and --strict refuses a run that measured less than it claims");
      return "not measured: the broker serves more than this run";
    }
    const globalAfter = await globals();
    const moved = Object.keys({ ...globalBefore, ...globalAfter }).filter(
      (key) => globalBefore[key] !== globalAfter[key],
    );
    must(moved.length === 0, moved.join(", "));
    return "none moved";
  });

  await check("the control take got the canary's message and moved queue_get_total by exactly 1", async () => {
    const take = await basicGetOnce(
      { ...amqpAdmin, username: "studio-wide-read", password: TARGET.fixturePassword },
      CANARY,
    );
    must(take.kind === "get-ok", take.kind);
    await sleep(1000);
    const control = await scrape();
    const verdict = controlMoved(after["/"] ?? {}, control["/"] ?? {}, CANARY);
    must(verdict === null, verdict ?? "");
    return "moved by 1";
  });

  const beforePeeks = await scrape();
  try {
    for (const queue of RABBITMQ_SEED_TABLE.filter(
      (q) => q.vhost === "/" && q.type !== "stream" && q.messages.length,
    )) {
      const allowed = queue.type === "classic" || RABBITMQ_CONVERTING_DIGESTS.has(TARGET.digest);
      const held = queue.messages.length;
      // oxlint-disable-next-line no-await-in-loop -- the checks run one at a time, in order
      await check(
        `a peek at ${queue.name} ${allowed ? "shows every message and removes none" : "is refused"}`,
        async () => {
          if (!allowed) {
            const { error } = refused(
              "POST /api/db/query",
              await peek(PEEKER, peekRequest(queue.name, RABBITMQ_PEEK_MAX_ROWS)),
            );
            must(error === peekOfQuorum(queue.name), error);
            return error;
          }
          const sizes: string[] = [];
          for (let round = 0; round < 2; round++) {
            const page = answered<Page>(
              "POST /api/db/query",
              // oxlint-disable-next-line no-await-in-loop -- the second peek shows what the first one left
              await peek(PEEKER, peekRequest(queue.name, RABBITMQ_PEEK_MAX_ROWS)),
            );
            must(page.rows.length === held, `peek ${round + 1}: ${page.rows.length} rows, the seed's ${held}`);
            must(
              page.rows.every((row) => row.redelivered === (round === 1)),
              `peek ${round + 1}: redelivered ${page.rows.map((row) => row.redelivered).join(", ")}`,
            );
            sizes.push(JSON.stringify(page.rows.map((row) => row.payload)));
          }
          must(sizes[0] === sizes[1], `the order changed: ${sizes.join(" then ")}`);
          return `${held} rows twice, in one order`;
        },
      );
    }
    await check(`repeated peeks of ${RABBITMQ_PEEK_MAX_ROWS} lose no message of a queue that holds more`, async () => {
      const deep = `/api/queues/%2F/${DEEP}`;
      const more = 8;
      const type = RABBITMQ_CONVERTING_DIGESTS.has(TARGET.digest) ? "quorum" : "classic";
      await admin.call("DELETE", deep, undefined, [204, 404]);
      await admin.call("PUT", deep, {
        durable: true,
        arguments: { "x-queue-type": type, ...(type === "quorum" ? { "x-delivery-limit": 1 } : {}) },
      });
      try {
        const publisher = await TestPublisher.open(amqpAdmin);
        for (let n = 0; n < RABBITMQ_PEEK_MAX_ROWS + more; n++) {
          // oxlint-disable-next-line no-await-in-loop -- one message at a time, so their order is known
          await publisher.publish("", DEEP, new TextEncoder().encode(`m${n}`));
        }
        await publisher.close();
        // A failed delivery counted by a peek would drop its message at the third one, past a delivery limit of 1.
        for (let round = 1; round <= 4; round++) {
          const page = answered<Page>(
            "POST /api/db/query",
            // oxlint-disable-next-line no-await-in-loop -- each peek shows what the ones before it left
            await peek(PEEKER, peekRequest(DEEP, RABBITMQ_PEEK_MAX_ROWS)),
          );
          const shown = page.rows.map((row) => row.payload).join(" ");
          must(
            shown === Array.from({ length: RABBITMQ_PEEK_MAX_ROWS }, (_, n) => `m${n}`).join(" "),
            `peek ${round}: ${shown}`,
          );
          const behind = peekBehind(more, RABBITMQ_PEEK_MAX_ROWS, RABBITMQ_PEEK_MAX_ROWS);
          must(notices(page.warnings).includes(behind), `peek ${round}: ${notices(page.warnings).join(" | ")}`);
        }
      } finally {
        await admin.call("DELETE", deep);
      }
      return `a ${type} queue of ${RABBITMQ_PEEK_MAX_ROWS + more}, four times`;
    });
  } finally {
    answered("POST /api/db/disconnect", await studio.post("/api/db/disconnect", { connection: PEEKER }));
  }
  await sleep(1000);
  await check("the peeks were taken for an acknowledgement and put back, from their own queues alone", async () => {
    const peeked = await scrape();
    const moved: string[] = [];
    for (const vhost of RABBITMQ_FIXTURE_VHOSTS) {
      for (const queue of RABBITMQ_SEED_TABLE.filter((q) => q.vhost === vhost && q.type !== "stream")) {
        const was = beforePeeks[vhost]?.[queue.name] ?? {};
        const is = peeked[vhost]?.[queue.name] ?? {};
        const allowed = queue.type === "classic" || RABBITMQ_CONVERTING_DIGESTS.has(TARGET.digest);
        const taken = vhost === "/" && allowed ? 2 * queue.messages.length : 0;
        for (const counter of TAKE_COUNTERS) {
          const delta = (is[counter] ?? 0) - (was[counter] ?? 0);
          const expected = counter === "queue_get_ack_total" ? taken : 0;
          must(delta === expected, `${queue.name}: ${counter} moved by ${delta}, not ${expected}`);
        }
        if (taken > 0) moved.push(`${queue.name} ${taken}`);
      }
    }
    return moved.join(", ");
  });

  await sleep(6000);
  const leftover = await studioConnections(admin);
  await check("the connection listing sees a connection named LibreDB Studio (the control)", async () => {
    const marker = await TestAmqpConnection.open(amqpAdmin, STUDIO_CONNECTION_NAME);
    let seen = 0;
    try {
      for (let attempt = 0; attempt < 20 && seen === 0; attempt++) {
        // oxlint-disable-next-line no-await-in-loop -- the listing is asked again until it shows the marker
        seen = await studioConnections(admin);
        // oxlint-disable-next-line no-await-in-loop -- the next try waits its turn
        if (seen === 0) await sleep(500);
      }
    } finally {
      await marker.close();
    }
    must(seen === 1, `${seen} listed`);
    return "1 listed";
  });
  await check("6 s after the run, no connection named LibreDB Studio is left", () => {
    must(leftover === 0, `${leftover} left`);
    return "none left";
  });

  outcomes.finish(env.LIBREDB_LIVE_BASE_URL);
}

await main();
