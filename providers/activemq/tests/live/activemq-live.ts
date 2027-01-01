/**
 * The package against real brokers: builds the package, then starts each tested version of Apache Artemis and of
 * Apache ActiveMQ Classic, one after the other (stack.ts), fills it through its own client library (seed.ts) and runs
 * the checks of live-checks.ts on the built bundle under Bun and under Node.js. Every request passes a recorder that
 * knows what the package may send (recorder.ts). At the end a queue that was looked at in every way is compared with
 * its twin that was not: its figures, and what a consumer then gets of it. The containers are removed at the end, also
 * after a failure, and the exit code is 1 when a check failed.
 *
 * It needs Docker with 1 CPU and 1.5 GB for a broker, and `node` and `javac` on the path. Run it from the package:
 *   bun run live:activemq
 * With `-- --capture` it also writes the fixtures the tests replay (captures.ts), and with `-- 6.4.1` it runs that
 * version alone.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildPackage } from "../../build-steps.mjs";
import { capture } from "./captures";
import { type Recorder, startRecorder } from "./recorder";
import { hold, prepareSeeder, seed } from "./seed";
import { ask, type Broker, BROKERS, startBroker, stopBroker } from "./stack";

const scratch = mkdtempSync(join(tmpdir(), "activemq-live-"));
const bundle = join(scratch, "out", "dist", "index.mjs");
let failed = false;
// An interrupted run leaves no broker behind.
process.once("SIGINT", () => {
  stopBroker();
  process.exit(130);
});

function tell(isRight: boolean, what: string): void {
  if (!isRight) failed = true;
  console.log(`${isRight ? "ok   " : "FAIL "} ${what}`);
}

const NAMES: readonly string[] = [
  ...[
    "a.b",
    "a b",
    "a=b",
    "a*b",
    "a?b",
    "a'b",
    "a:b",
    "b,c",
    'q"x',
    "back\\slash",
    "a/b",
    "a#b",
    "50%",
    "$1",
    "{queue}",
  ],
  ...["limit", "where", "#x", "\u0130zmir", "\u4f60\u597d", "emoji\ud83d\ude00", "x".repeat(200), "a\tb", "a::b"],
];
const RUNTIMES = [
  { name: "bun", path: process.execPath },
  { name: "node", path: "node" },
] as const;

/** The names of the queues the broker has. */
async function queuesOf(broker: Broker): Promise<readonly string[]> {
  const text =
    broker.engine === "artemis"
      ? await ask(broker, {
          type: "read",
          mbean: 'org.apache.activemq.artemis:broker="0.0.0.0"',
          attribute: "QueueNames",
        })
      : await ask(broker, {
          type: "read",
          mbean: "org.apache.activemq:type=Broker,brokerName=*,destinationType=Queue,destinationName=*",
          attribute: ["Name"],
        });
  const { value } = JSON.parse(text) as { value: readonly string[] | Readonly<Record<string, { Name: string }>> };
  return Array.isArray(value) ? (value as readonly string[]) : Object.values(value).map(({ Name: name }) => name);
}

/** A queue's figures that a look could change, read past the package. */
async function figuresOf(broker: Broker, queue: string): Promise<string> {
  const isArtemis = broker.engine === "artemis";
  const text = await ask(broker, {
    type: "read",
    mbean: isArtemis
      ? `org.apache.activemq.artemis:broker="0.0.0.0",component=addresses,address="${queue}",subcomponent=queues,routing-type="anycast",queue="${queue}"`
      : `org.apache.activemq:type=Broker,brokerName=localhost,destinationType=Queue,destinationName=${queue}`,
    attribute: isArtemis
      ? [
          "MessageCount",
          "DeliveringCount",
          "MessagesAdded",
          "MessagesAcknowledged",
          "MessagesExpired",
          "MessagesKilled",
        ]
      : ["QueueSize", "InFlightCount", "EnqueueCount", "DequeueCount", "DispatchCount", "ExpiredCount", "ForwardCount"],
  });
  return JSON.stringify((JSON.parse(text) as { value: unknown }).value);
}

/** Fills the broker and answers those of NAMES that became a queue of their own with a message in it. */
async function fill(broker: Broker): Promise<readonly string[]> {
  prepareSeeder(broker, join(scratch, broker.version));
  const refused = seed(broker, [
    ["kinds", "kinds"],
    ["numbered", "numbered", 1_000, 20],
    ["numbered", "deep", 20_000, 20],
    ["numbered", "twin", 10, 20],
    ["numbered", "untouched", 10, 20],
    ["numbered", "held", 5, 20],
    ["texts", "texts"],
    ["text", "large", 250_000],
    ["bytes", "large", 300_000],
    ["names", ...NAMES, "pair_a", "pair:a"],
    ["rollback", "twin", 1],
    ["rollback", "untouched", 1],
    ["topic", "prices", 2],
    ...(broker.engine === "artemis" ? [["later", "later", 3_600_000] as const] : []),
  ]);
  for (const line of refused) console.log(`      ${line}`);
  seed(broker, [["durable", "prices", "audit", "n > 1"]], "auditor");
  seed(
    broker,
    RUNTIMES.map(({ name }) => ["brief", `brief-${name}`, 6, 1_500] as const),
  );
  hold(broker, "held", 3);
  await new Promise((resolve) => setTimeout(resolve, 5_000));
  const queues = new Set(await queuesOf(broker));
  return NAMES.filter((name) => queues.has(name) && !refused.some((line) => line.startsWith(`no queue ${name}:`)));
}

/** Runs the checks on the broker under one runtime after the other. */
async function check(broker: Broker, port: number, names: readonly string[], asItComes: boolean): Promise<void> {
  const file = join(scratch, "input.json");
  for (const { name, path } of RUNTIMES) {
    writeFileSync(file, JSON.stringify({ bundle, ...broker, port, names, asItComes, brief: `brief-${name}` }), {
      mode: 0o600,
    });
    const child = Bun.spawn([path, join(import.meta.dir, "live-checks.ts"), file], {
      stdout: "inherit",
      stderr: "inherit",
      timeout: 300_000,
    });
    // oxlint-disable-next-line no-await-in-loop -- one runtime at a time, on the same broker.
    if ((await child.exited) !== 0) failed = true;
  }
}

/** What the package may have left behind, and what it sent, once every check ran. */
async function compare(broker: Broker, { strangers, sent }: Recorder, before: string): Promise<void> {
  tell(
    strangers.length === 0,
    `${sent.length} requests arrived, each a row of the table${strangers.map((each) => `\n      ${each}`).join("")}`,
  );
  const secrets = Object.values(broker.passwords);
  tell(!sent.some((each) => secrets.some((secret) => each.includes(secret))), "no password stands in a request");
  const [twin, untouched] = [await figuresOf(broker, "twin"), await figuresOf(broker, "untouched")];
  tell(twin === untouched && twin === before, `the figures of a queue are as before, and those of its twin: ${twin}`);
  const [got, wanted] = [seed(broker, [["drain", "twin"]]), seed(broker, [["drain", "untouched"]])];
  tell(
    got.length === 10 && got.join("\n") === wanted.join("\n"),
    `a consumer gets the same ${got.length} messages of both`,
  );
}

try {
  await buildPackage({ outdir: join(scratch, "out"), metafile: undefined });
  const chosen = BROKERS.filter(({ version }) => process.argv.includes(version));
  for (const each of chosen.length === 0 ? BROKERS : chosen) {
    /* oxlint-disable no-await-in-loop -- one broker at a time, so their memory is never held together. */
    const untouched = await startBroker(each, { asItComes: true });
    await check(untouched, untouched.port, [], true);
    const broker = await startBroker(each);
    const names = await fill(broker);
    console.log(`      ${names.length} of ${NAMES.length} names are a queue of their own`);
    const before = await figuresOf(broker, "twin");
    const recorder = await startRecorder(broker);
    await check(broker, recorder.port, names, false);
    recorder.close();
    if (process.argv.includes("--capture")) capture(broker, recorder.exchanges);
    await compare(broker, recorder, before);
    stopBroker();
    /* oxlint-enable no-await-in-loop */
  }
} finally {
  stopBroker();
  rmSync(scratch, { recursive: true, force: true });
}
console.log(failed ? "\nA check failed." : "\nEvery check passed.");
process.exit(failed ? 1 : 0);
