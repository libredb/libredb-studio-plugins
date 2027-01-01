/**
 * The live check's own checks: the package's built bundle against a real broker, run once under Bun and once under
 * Node.js. This file imports nothing of the package but the bundle it is given, so Node.js runs it as it is.
 *
 * Its one argument is a JSON file (activemq-live.ts writes it) with the bundle's path, the broker, its passwords and
 * what it was filled with. It prints one line for each check, never a password, and exits with 1 when one failed.
 */
import { lookup as resolve } from "node:dns";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

// oxlint-disable-next-line typescript/no-explicit-any -- the bundle is read as JavaScript, as Studio reads it.
type Loose = any;

interface Input {
  readonly bundle: string;
  readonly engine: "artemis" | "activemq";
  readonly version: string;
  readonly port: number;
  readonly origin?: string;
  readonly passwords: Readonly<Record<"studio" | "reader" | "narrow" | "outside", string>>;
  /** The queues the broker has of the names it was given, and the one with messages that are over for this runtime. */
  readonly names: readonly string[];
  readonly brief: string;
  /** Whether the broker runs as its image decides, with nothing in it. */
  readonly asItComes: boolean;
}

const input = JSON.parse(readFileSync(process.argv[2] as string, "utf8")) as Input;
const { engine, passwords } = input;
const { default: record } = (await import(pathToFileURL(input.bundle).href)) as { default: Loose };
const { impl } = record;
const isArtemis = engine === "artemis";
const isOldClassic = input.version.startsWith("5.");

const runtime = process.versions.bun === undefined ? `Node.js ${process.versions.node}` : `Bun ${process.versions.bun}`;
/** Everything the package answered or refused, to look for passwords in. */
const seen: string[] = [];
let failed = 0;
let passed = 0;

const context = (signal: AbortSignal = AbortSignal.timeout(60_000)) => ({
  deadline: Date.now() + 60_000,
  signal,
  env: { get: () => undefined },
  socketEgress: { lookup: () => (host: string, options: Loose, callback: Loose) => resolve(host, options, callback) },
});

async function open(user: keyof Input["passwords"], fields: object = {}, rest: object = {}): Promise<Loose> {
  const { handle } = await impl.open({
    ...context(),
    engine,
    connectionId: "live",
    connection: {
      ...{ host: "127.0.0.1", port: input.port, user, password: passwords[user] },
      ...(input.origin === undefined ? {} : { origin: input.origin }),
      ...fields,
    },
    egress: { blocksPrivateHosts: false, source: "default" },
    trust: { certificates: [] },
    policy: {
      readOnly: false,
      sendsStatements: true,
      allowExternalFileAccess: false,
      refuseWrites: false,
      managed: false,
      literalSeedFile: false,
    },
    ...rest,
  });
  return handle;
}

async function check(name: string, work: () => Promise<unknown>): Promise<void> {
  try {
    const wrong = await work();
    if (wrong !== undefined && wrong !== true)
      throw new Error(typeof wrong === "string" ? wrong : JSON.stringify(wrong));
    passed += 1;
    console.log(`ok    ${name}`);
  } catch (error) {
    failed += 1;
    console.log(`FAIL  ${name}: ${(error as Error).message}`);
  }
}

/** Nothing where the two are the same, and both where they are not. */
function same(actual: unknown, expected: unknown): string | undefined {
  const [a, b] = [JSON.stringify(actual), JSON.stringify(expected)];
  return a === b ? undefined : `got ${a}, expected ${b}`;
}

interface Answer {
  readonly rows: readonly Readonly<Record<string, unknown>>[];
  readonly warnings: readonly string[];
}

async function run(handle: Loose, statement: string, ctx = context(), runId?: string): Promise<Answer> {
  const { results, warnings } = await impl.console.execute(
    handle,
    { statement, runId, page: { limit: 501, offset: 0 } },
    ctx,
  );
  const [result] = results;
  const batch = await result.next({ maxRows: 100_000, maxBytes: 64 * 1_048_576, measure: () => 1 });
  await result.close();
  const answer = {
    rows: batch.rows.map((row: unknown[]) =>
      Object.fromEntries(
        result.columns.flatMap(({ name }: { name: string }, at: number) =>
          row[at] === undefined ? [] : [[name, row[at]]],
        ),
      ),
    ),
    warnings: warnings.map(({ message }: { message: string }) => message),
  };
  seen.push(JSON.stringify(answer));
  return answer;
}

async function refusal(work: () => Promise<unknown>): Promise<string> {
  const error = await work().then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  if (!(error instanceof Error)) return "nothing was refused";
  seen.push(error.message, String(error.stack), String((error as Loose).cause?.stack));
  return error.message;
}

const says = async (work: () => Promise<unknown>, words: string): Promise<string | undefined> => {
  const message = await refusal(work);
  return message.includes(words) ? undefined : message;
};
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));
const written = (name: string): string => record.functions[engine].queueCommand([name]);
const tree = (handle: Loose, request: object) => impl.objects.tree(handle, request, context());

console.log(`\n${input.engine} ${input.version} under ${runtime}`);

async function signIns(): Promise<void> {
  await check("a wrong password is refused, and held back then", async () => {
    const wrong = { password: "not-the-password-of-anyone" };
    const first = await says(() => open("studio", wrong), "refused the user or the password");
    return first ?? says(() => open("studio", wrong), "Nothing was sent: this password is tried again in");
  });
  // Artemis lets an address in again a second or two after its wrong password.
  await sleep(2_500);
  await check("a user without a role of the console is refused", () =>
    says(() => open("outside"), isArtemis ? "HAWTIO_ROLES" : "refused this address or this user"),
  );
  await sleep(2_500);
  await check("another path is none of a bridge", () =>
    says(
      () => open("studio", { apiPath: "/nowhere/jolokia" }),
      `has it under ${isArtemis ? "/console" : "/api"}/jolokia`,
    ),
  );
  // The list of 5.19 is for browsers alone: it is not held against a request itself.
  if (!isOldClassic) {
    await check("an origin the broker does not take is named", () =>
      says(
        () => open("studio", { origin: "http://elsewhere.example" }),
        "does not take requests with the origin http://elsewhere.example. Write",
      ),
    );
  }
  if (isArtemis) {
    await check("the origin that is sent where the field is empty is named as well", () =>
      says(
        () => open("studio", { origin: "" }),
        "with the origin http://localhost:8161. Write the one it takes into Origin",
      ),
    );
  }
  await check("the other product is told apart", () =>
    says(
      () =>
        open(
          "studio",
          { apiPath: isArtemis ? "/console/jolokia" : "/api/jolokia" },
          { engine: isArtemis ? "activemq" : "artemis" },
        ),
      "This is the bridge of another product",
    ),
  );
}

async function looks(handle: Loose): Promise<void> {
  await check("the broker tells its version, and Test Connection has nothing to add", async () => {
    const { description } = await impl.health(handle, context());
    const { cautions } = await impl.testConnection.check(handle, context());
    return same([String(description).endsWith(` ${input.version}`), cautions], [true, []]);
  });
  await check("the overview tells its figures", async () => {
    const { overview } = await impl.monitoring.panel(handle, { panel: "overview" }, context());
    const ids = overview.metrics.map(({ id }: { id: string }) => id);
    const wanted = isArtemis
      ? "messages,added,acknowledged,consumers,connections,memory,disk,addresses,diverts,bridges"
      : "messages,added,acknowledged,consumers,connections,producers,memory,store,temp";
    return same([ids.join(), overview.tableCount > 10], [wanted, true]);
  });
  await check("every kind of the tree lists, describes and shows its source", async () => {
    const { counts } = await tree(handle, { action: "count" });
    for (const kind of Object.keys(counts)) {
      // oxlint-disable-next-line no-await-in-loop -- one after another, within what the broker takes in a second.
      const { objects } = await tree(handle, { action: "list", kind });
      if (objects.length !== counts[kind].count || objects.length === 0)
        return `${kind}: ${JSON.stringify(counts[kind])}`;
      const { path } = objects.find(({ name }: { name: string }) => name === "twin") ?? objects[0];
      if (kind === "queue") {
        // oxlint-disable-next-line no-await-in-loop -- as above.
        const { detail } = await tree(handle, { action: "describe", kind, path });
        if (detail.columns.length < 18) return `${detail.columns.length} columns`;
      } else {
        // oxlint-disable-next-line no-await-in-loop -- as above.
        const { parts } = await impl.objects.source(handle, { kind, path }, context());
        seen.push(JSON.stringify(parts));
        if (typeof JSON.parse(parts[0].text) !== "object") return `${kind} has no source`;
      }
    }
    return undefined;
  });
  await check("every list of the editor has its rows", async () => {
    const lists = isArtemis
      ? ["queues", "addresses", "consumers", "connections", "consumers held"]
      : ["queues", "topics", "subscriptions", "consumers", "connections", "consumers held"];
    for (const list of lists) {
      // oxlint-disable-next-line no-await-in-loop -- as above.
      const { rows } = await run(handle, list);
      if (rows.length === 0) return `${list} is empty`;
    }
    return undefined;
  });
  await check("each message of its kind is shown by its body", async () => {
    const { rows } = await run(handle, "browse kinds");
    const forms = rows.map(({ type, body_form: form }) => `${type ?? "-"}:${form ?? "-"}`);
    const held = "bytes, as the broker holds them";
    const none = "-:not shown by the broker";
    return same(
      forms,
      isArtemis
        ? [
            ...["text:text", "bytes:bytes", "bytes:bytes as text", "bytes:bytes"],
            ...[`map:${held}`, `stream:${held}`, `object:${held}`, "message:-", "text:text", "text:text", "text:text"],
          ]
        : [
            ...["text:text", "bytes:bytes", "bytes:bytes as text", "bytes:bytes as text"],
            ...["map:map", none, none, none, "text:text", "text:text", "text:text"],
          ],
    );
  });
  await check("a number keeps its digits, and a property its name", async () => {
    const [row] = (await run(handle, "browse kinds limit 1")).rows;
    const properties = String(row?.properties);
    return same(
      ['"big":"9007199254740993"', '"most":"9223372036854775807"', '"__proto__":"a name'].map((each) =>
        properties.includes(each),
      ),
      [true, true, true],
    );
  });
  await check("a limit says how many there are, and a filter finds what stands near the head", async () => {
    const few = await run(handle, "browse numbered limit 3");
    const found = await run(handle, "browse numbered limit 3 where n = 7");
    const many = await run(handle, "browse numbered limit 2 where n > 7");
    return same(
      [few.rows.length, few.warnings[0], found.rows.length, many.warnings[0]],
      [
        3,
        `The first 3 of 1,000 messages are shown. Raise limit to see more, up to ${isArtemis ? "1,000" : "400"}.`,
        1,
        "The first 2 messages that match are shown, and more match.",
      ],
    );
  });
  await check("a filter for the last of 1,000 messages is answered as the product can", async () => {
    const { rows, warnings } = await run(handle, "browse numbered where n = 999");
    return same(
      [rows.length, warnings],
      isArtemis
        ? [1, []]
        : [
            0,
            [
              isOldClassic
                ? "ActiveMQ Classic looks at the first messages of a queue alone, 400 unless its policy says otherwise, and this queue holds 1,000."
                : "ActiveMQ Classic looked at the first 400 of 1,000 messages alone. One further behind is not found.",
            ],
          ],
    );
  });
  await check("a filter the broker cannot read is refused in the package's words", () =>
    says(() => run(handle, "browse numbered where n ="), "The broker cannot read this filter."),
  );
  await check("a queue that is not there is named", () =>
    says(() => run(handle, "browse Numbered"), "There is no queue Numbered. Names count capital letters"),
  );
  await check("each queue is found by its name as the tree writes it", async () => {
    for (const name of input.names) {
      // oxlint-disable-next-line no-await-in-loop -- as above.
      const { rows } = await run(handle, written(name));
      if (rows.length !== 1 || rows[0]?.body !== `in ${name}`)
        return `${JSON.stringify(name)}: ${JSON.stringify(rows)}`;
    }
    return undefined;
  });
  await check("a cancel ends a run, and the next one is answered", async () => {
    const waiting = refusal(() => run(handle, "browse deep limit 400 where n > 1", context(), "a run"));
    await sleep(5);
    const { cancelled } = await impl.console.cancel(handle, { runId: "a run" }, context());
    return same(
      [cancelled, await waiting, (await run(handle, "browse numbered limit 1")).rows.length],
      [true, "The request was cancelled.", 1],
    );
  });
  await check("what is not there is refused before anything is sent", async () => {
    for (const line of [
      "purge numbered",
      "browse a where XPATH '//a'",
      "browse a where n = 1 -- x",
      isArtemis ? "topics" : "addresses",
    ]) {
      // oxlint-disable-next-line no-await-in-loop -- as above.
      const message = await refusal(() => run(handle, line));
      if (!message.endsWith("Nothing was sent.")) return `${line}: ${message}`;
    }
    return undefined;
  });
  await check("the twin is looked at in every way there is", async () => {
    const { rows } = await run(handle, "browse twin limit 400");
    await run(handle, "browse twin limit 2 where n > 1");
    await run(handle, "consumers twin");
    if (!isArtemis) await run(handle, `message twin ${String(rows[0]?.id)}`);
    return same(rows.length, 10);
  });
}

async function ofArtemis(handle: Loose): Promise<void> {
  await check("a text is cut at 256 characters with a word about it", async () => {
    const { rows, warnings } = await run(handle, "browse texts");
    return same(
      [rows.map(({ body }) => String(body).slice(-10)), warnings.length, warnings[0]?.includes("3 texts here end")],
      [["mnopqrstuv", ", + 1 more", String(rows[2]?.body).slice(-10), ", + 3 more"], 1, true],
    );
  });
  await check("a large message is told and not shown", async () => {
    const { rows, warnings } = await run(handle, "browse large");
    return same(
      [rows.map(({ body_form: form }) => form), warnings[0]?.startsWith("2 messages are large")],
      [["large, not shown by the broker", "large, not shown by the broker"], true],
    );
  });
  await check("what is out for delivery or for later is counted", async () => {
    const held = await run(handle, "browse held");
    const later = await run(handle, "browse later");
    return same(
      [held.rows.length, held.warnings, later.warnings],
      [
        2,
        ["3 messages are out for delivery; Artemis does not show them."],
        ["1 message is scheduled for later; Artemis does not show it."],
      ],
    );
  });
  await check("a message whose time is over is shown with that time until the broker takes it", async () => {
    const { rows } = await run(handle, `browse ${input.brief}`);
    return same(rows.filter(({ expires }) => Date.parse(String(expires)) > Date.now()).length, 0);
  });
  await check("a user who may look needs no more", async () => {
    const reader = await open("reader");
    const { rows } = await run(reader, "browse numbered limit 2");
    const { cautions } = await impl.testConnection.check(reader, context());
    await impl.close(reader, context());
    return same([rows.length, cautions], [2, []]);
  });
  await check("a user who may read alone is told what is missing", async () => {
    const narrow = await open("narrow");
    const message = await refusal(() => run(narrow, "queues"));
    const { cautions } = await impl.testConnection.check(narrow, context());
    const { counts } = await tree(narrow, { action: "count" });
    await impl.close(narrow, context());
    return same(
      [message, cautions.map(({ id }: { id: string }) => id), counts.queue.unavailable],
      [
        "This user may not list the queues. The role needs it in etc/management.xml.",
        ["tree-refused"],
        "This user may not list the queues. The role needs it in etc/management.xml.",
      ],
    );
  });
}

async function ofClassic(handle: Loose): Promise<void> {
  await check("messages whose time is over leave the queue, with a word about it", async () => {
    const { rows, warnings } = await run(handle, `browse ${input.brief}`);
    const again = await run(handle, `browse ${input.brief}`);
    return same(
      [rows.length, warnings, again.rows.length, again.warnings],
      [
        3,
        [
          "While this ran, the broker took 3 messages out of the queue, since their time was over. A browse makes it look.",
        ],
        3,
        [],
      ],
    );
  });
  await check("a browse shows a few bytes of a byte message, and its id shows more", async () => {
    const cut = await run(handle, "browse large limit 20 where JMSPriority = 4");
    const [message] = cut.rows.filter(({ type }) => type === "bytes");
    const one = await run(handle, `message large ${String(message?.id)}`);
    return same(
      [
        message?.body_bytes,
        String(message?.body).length,
        cut.warnings[0]?.startsWith("1 byte message is shown"),
        String(one.rows[0]?.body).length,
      ],
      [300_000, 2 + 2 * 21, true, 2 + 2 * 255],
    );
  });
  await check("an id that is none, and one of no message, are told apart", async () => {
    const [row] = (await run(handle, "browse numbered limit 1")).rows;
    const none = `${String(row?.id).replace(/:[0-9]+$/, "")}:999999`;
    return (
      (await says(() => run(handle, "message numbered what"), "This is no id of a message.")) ??
      says(() => run(handle, `message numbered ${none}`), "This queue holds no message with this id.")
    );
  });
  await check("of two queues under one name the second is not mistaken for the first", () =>
    says(() => run(handle, 'browse "pair:a"'), "The broker keeps this queue, pair:a, and pair_a under one name"),
  );
}

if (input.asItComes && isArtemis) {
  await check("a broker as its image comes takes the origin that is sent where the field is empty", async () => {
    const handle = await open("studio");
    const { rows } = await run(handle, "queues");
    await impl.close(handle, context());
    return same(rows.length > 0, true);
  });
} else if (input.asItComes) {
  await check("a broker that answers its own machine alone says where that is changed", () =>
    says(() => open("studio"), "InetAccessHandler in conf/jetty/jetty-security.xml"),
  );
} else {
  await signIns();
  const handle = await open("studio");
  await looks(handle);
  await (isArtemis ? ofArtemis(handle) : ofClassic(handle));
  await impl.close(handle, context());
  await check("a closed connection sends nothing more", () => says(() => run(handle, "queues"), "was closed"));
}
await check(`none of ${seen.length} texts holds a password`, async () => {
  const secrets = Object.entries(passwords).flatMap(([user, password]) => [
    password,
    encodeURIComponent(password),
    Buffer.from(`${user}:${password}`).toString("base64"),
    Buffer.from(password).toString("base64").replace(/=+$/, ""),
    Buffer.from(password).toString("hex"),
  ]);
  return same(seen.filter((text) => secrets.some((secret) => text.includes(secret))).length, 0);
});
console.log(`${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
