/**
 * The live check's own checks: the package's built bundle against a real server, run once under Bun and once under
 * Node.js. This file imports nothing of the package but the bundle it is given, so Node.js runs it as it is.
 *
 * Every request of the package goes through a proxy of this file, which keeps what each asked for and forwards to the
 * one server it was started for. A server with TLS is asked without it, so the package's own TLS is what is looked at.
 *
 * Its one argument is a JSON file (dgraph-live.ts writes it) with the bundle's path and the server. It prints one line
 * for each check, never a credential, and exits with 1 when one failed.
 */
import { lookup as resolve } from "node:dns";
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, request as httpRequest, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { setTimeout as pause } from "node:timers/promises";
import { pathToFileURL } from "node:url";

// oxlint-disable-next-line typescript/no-explicit-any -- the bundle is read as JavaScript, as Studio reads it.
type Loose = any;

interface Input {
  readonly bundle: string;
  readonly mode: string;
  readonly version: string;
  readonly port: number;
  readonly zeroPort: number;
  readonly grpcPort: number;
  readonly token?: string;
  readonly password?: string;
  readonly ca?: string;
  readonly users: Readonly<Record<"ann" | "nora", string>>;
  /** How long a token of a user lasts. */
  readonly tokenSeconds: number;
  /** How many nodes have a number. */
  readonly numbers: number;
}

const input = JSON.parse(readFileSync(process.argv[2] as string, "utf8")) as Input;
const { default: record } = (await import(pathToFileURL(input.bundle).href)) as { default: Loose };
const { impl } = record;
const functions = record.functions.dgraph;

const runtime = process.versions.bun === undefined ? `Node.js ${process.versions.node}` : `Bun ${process.versions.bun}`;
/** Everything the package answered or refused, to look for credentials in. */
const seen: string[] = [];
let failed = 0;
let passed = 0;

/** What the package asked for: the method, the address and the text. */
const log: { readonly target: string; readonly text: string }[] = [];
/** The tokens the server gave out, which no answer of the package may hold. */
const issued = new Set<string>();

const proxy = createServer((incoming: IncomingMessage, response: ServerResponse) => {
  const { method = "", url: address = "", headers } = incoming;
  const sent: Buffer[] = [];
  incoming.on("data", (part: Buffer) => sent.push(part));
  incoming.on("end", () => log.push({ target: `${method} ${address}`, text: Buffer.concat(sent).toString("utf8") }));
  const forwarded = httpRequest({ host: "127.0.0.1", port: input.port, method, path: address, headers }, (answer) => {
    response.writeHead(answer.statusCode ?? 502, answer.headers);
    if (address.endsWith("/admin")) {
      answer.on("data", (part: Buffer) => {
        const [token] = /eyJ[\w.-]+/.exec(part.toString("utf8")) ?? [];
        if (token !== undefined) issued.add(token);
      });
    }
    answer.pipe(response);
  });
  forwarded.on("error", () => response.destroy());
  response.on("close", () => forwarded.destroy());
  incoming.pipe(forwarded);
});
await new Promise<void>((resume) => proxy.listen(0, "127.0.0.1", resume));
const PORT = input.ca === undefined ? (proxy.address() as AddressInfo).port : input.port;

const socketEgress = {
  lookup: () => (host: string, options: Loose, callback: Loose) => resolve(host, options, callback),
};
const context = (ms = 60_000, signal = AbortSignal.timeout(ms)) => ({
  deadline: Date.now() + ms,
  signal,
  env: { get: () => undefined },
  socketEgress,
});

type Fields = Readonly<Record<string, string | number | boolean>>;
const SIGN_IN: Fields =
  input.password === undefined
    ? input.token === undefined
      ? {}
      : { password: input.token }
    : { user: "groot", password: input.password };
const TLS = input.ca === undefined ? undefined : { mode: "verify-full", caCert: input.ca };

async function open(fields: Fields = SIGN_IN, tls: object | undefined = TLS): Promise<Loose> {
  const { handle } = await impl.open({
    ...context(),
    engine: "dgraph",
    connectionId: "live",
    connection: { host: "127.0.0.1", port: PORT, ...fields },
    ...(tls === undefined ? {} : { tls }),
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
  });
  return handle;
}

function must(condition: unknown, what: string): void {
  if (condition !== true) throw new Error(what);
}

function equal(actual: unknown, expected: unknown): void {
  const [left, right] = [JSON.stringify(actual), JSON.stringify(expected)];
  if (left !== right) throw new Error(`expected ${right?.slice(0, 600)}, got ${left?.slice(0, 600)}`);
}

async function check(name: string, work: () => Promise<unknown>): Promise<void> {
  const started = performance.now();
  try {
    await work();
    passed += 1;
    console.log(`ok    ${name} (${Math.round(performance.now() - started)} ms)`);
  } catch (error) {
    failed += 1;
    console.log(`FAIL  ${name}: ${(error as Error).message}`);
  }
}

function note<T>(answer: T): T {
  seen.push(JSON.stringify(answer));
  return answer;
}

async function refusal(work: Promise<unknown>): Promise<string> {
  const error = await work.then(
    () => undefined,
    (thrown: unknown) => thrown as Error,
  );
  if (error === undefined) throw new Error("nothing was refused");
  note([error.message, error.stack, String(error.cause)]);
  return error.message;
}

interface Read {
  readonly names: readonly string[];
  readonly rows: Record<string, unknown>[];
  readonly texts: readonly string[];
  readonly warnings: readonly string[];
}

/** Runs a query and takes every row of its page. */
async function read(
  handle: Loose,
  statement: string,
  page: object = { unlimited: true },
  runId?: string,
): Promise<Read> {
  const answer = await impl.console.execute(handle, { statement, page, runId }, context());
  const [result] = answer.results;
  const names: string[] = result.columns.map((column: { name: string }) => column.name);
  const rows: Record<string, unknown>[] = [];
  let end: Loose;
  try {
    for (let done = false; !done;) {
      // oxlint-disable-next-line no-await-in-loop -- one pull after another, as the host asks.
      const batch = await result.next({ maxRows: 10_000, maxBytes: 8_388_608, measure: () => 100 });
      names.push(...(batch.newColumns ?? []).map((column: { name: string }) => column.name));
      for (const row of batch.rows) {
        rows.push(
          Object.fromEntries(names.map((name, at) => [name, row[at]]).filter(([, cell]) => cell !== undefined)),
        );
      }
      done = batch.done;
    }
  } finally {
    end = await result.close();
  }
  const warnings = [...(answer.warnings ?? []), ...(end?.warnings ?? [])].map(({ message }: Error) => message);
  const texts = [...(result.jsonTexts ?? [])].map(({ text }: { text: string }) => text);
  if (rows.length < 100) note([rows, warnings]);
  return { names, rows, texts, warnings };
}

const tree = (handle: Loose, request: object): Promise<Loose> =>
  impl.objects.tree(handle, { container: [], ...request }, context()).then(note);
const panel = (handle: Loose, name: string): Promise<Loose> =>
  impl.monitoring.panel(handle, { panel: name }, context()).then(note);
const namesOf = async (handle: Loose, kind: string): Promise<string[]> =>
  (await tree(handle, { action: "list", kind })).objects.map(({ name }: { name: string }) => name);

console.log(`# ${input.mode}, ${runtime}`);

const WRONG_SIGN_IN = "Dgraph refused the sign-in.";

await check("what is likely to be entered wrong is told by its own sentence", async () => {
  const cases: [Fields, string, object?][] = [
    [{ ...SIGN_IN, apiPath: "/graph" }, "The answer is not one of Dgraph. Check Host, Port and Path prefix."],
    [{ ...SIGN_IN, port: input.zeroPort }, "", TLS],
    [{ ...SIGN_IN, port: input.grpcPort }, "", TLS],
    [
      { ...SIGN_IN, user: "nobody", password: "no-such-password" },
      input.token === undefined ? WRONG_SIGN_IN : "This server asks for its security token at the sign-in of a user",
    ],
  ];
  if (input.ca === undefined) cases.push([{ ...SIGN_IN }, "", { mode: "verify-system" }]);
  else
    cases.push(
      [{}, "This port speaks TLS. Choose an SSL mode under SSL / TLS.", { mode: "disable" }],
      [{}, "", { mode: "verify-system" }],
    );
  for (const [fields, sentence, tls = TLS] of cases) {
    // oxlint-disable-next-line no-await-in-loop -- one open after another.
    const said = await refusal(open(fields, tls));
    console.log(
      `#     ${fields.port === input.zeroPort ? "the port of Zero" : fields.port === input.grpcPort ? "the port of gRPC" : JSON.stringify(tls?.constructor === Object ? { ...(tls as Fields), caCert: undefined } : {})}: ${said}`,
    );
    must(said.startsWith(sentence), `${said} is not ${sentence}`);
  }
});

if (input.token !== undefined) {
  await check("a server with a security token asks for it, and takes it as the password", async () => {
    equal(
      await refusal(open({})),
      "This server asks for its security token. Leave User empty and enter the token as the password.",
    );
    equal(
      await refusal(open({ password: "another" })),
      "This server did not take the token in Password as its security token.",
    );
  });
}
if (input.password !== undefined) {
  await check("a server with access control lists asks for a user", async () => {
    equal(await refusal(open({})), "This server asks for a user. Enter User and Password.");
    must((await refusal(open({ ...SIGN_IN, tenant: "77" }))).startsWith(WRONG_SIGN_IN), "another namespace is refused");
  });
}

let handle = await open();

await check("the tree has the three kinds, each object with its fields and indexes", async () => {
  const { counts } = await tree(handle, { action: "count" });
  equal([counts.type.count, counts.edge.count], [3, 3]);
  equal(await namesOf(handle, "type"), ["Person", "User", "film/Show"]);
  equal(await namesOf(handle, "edge"), ["boss", "friend", "next"]);
  const { details } = await tree(handle, { action: "describeMany", kind: "type" });
  const typesOf = (at: number) => Object.fromEntries(details[at].columns.map((each: Fields) => [each.name, each.type]));
  const { name, nick, friend, boss, secret } = typesOf(0);
  equal([name, nick, friend, boss, secret], ["string @lang", "[string]", "[uid]", "uid", "password"]);
  equal(typesOf(2), { uid: "uid", "film/title": "string", "~friend": "[uid]" });
  const { detail } = await tree(handle, { action: "describe", kind: "edge", path: ["friend"] });
  equal(
    detail.indexes.map((each: Fields) => each.name),
    ["friend @reverse", "friend @count"],
  );
});

await check("every query a click writes is one Dgraph takes", async () => {
  const { details } = await tree(handle, { action: "describeMany", kind: "type" });
  for (const { path, columns } of details) {
    for (const text of [functions.dgraphTable(path), functions.dgraphSelect(path, columns)]) {
      // oxlint-disable-next-line no-await-in-loop -- one query after another.
      const { rows, warnings } = await read(handle, text);
      must(rows.length > 0 && warnings.length === 0, `${text} answered ${rows.length} rows, ${warnings.join()}`);
    }
  }
  const ends = ["friend", "~friend"].map((name) => ({ name, type: "[uid]" }));
  const { rows: people } = await read(handle, functions.dgraphSelect(["Person"], ends));
  equal(people.find(({ uid }) => uid === "0x12")?.["~friend"], [{ uid: "0x10" }, { uid: "0x11" }]);
  for (const kind of ["type", "predicate", "edge"]) {
    // oxlint-disable-next-line no-await-in-loop -- one kind after another.
    for (const name of await namesOf(handle, kind)) {
      for (const action of kind === "type" ? ["count"] : ["nodes", "count"]) {
        // oxlint-disable-next-line no-await-in-loop -- one query after another.
        const { rows } = await read(handle, functions.dgraphRowAction([name], action, { kind, readOnly: false }));
        must(rows.length > 0, `${action} of ${name} answered nothing`);
      }
    }
  }
});

await check("every kind of value comes as it was written", async () => {
  const query =
    "{ q(func: uid(0x10)) { uid name name@tr age height worth big born alive nick place secret friend { name } } }";
  const { rows, texts } = await read(handle, query);
  const [row = {}] = rows;
  equal(
    [row.uid, row.name, row["name@tr"], row.age, row.height, row.big, row.born, row.alive],
    ["0x10", "Ada", "Ada in Turkish", 36, 1.7, "9007199254740993", "1990-12-10T09:30:00Z", true],
  );
  // One version writes it with an exponent, and each with every digit.
  must(String(row.worth).replace(/\D/g, "").startsWith("12345678901234567890123456789"), `it is ${String(row.worth)}`);
  equal(
    [(row.nick as string[]).toSorted(), row.place],
    [["A", "Countess"], { type: "Point", coordinates: [28.97, 41.01] }],
  );
  equal(["secret" in row, JSON.stringify(row.friend).includes("Bob"), texts], [false, true, []]);
});

await check("the forms of the language answer rows", async () => {
  const rowsOf = async (text: string) => (await read(handle, text)).rows;
  equal(await rowsOf('{ a(func: eq(name, "Ada")) { name } b(func: has(<film/title>)) { <film/title> } }'), [
    { block: "a", name: "Ada" },
    { block: "b", "film/title": "A film" },
  ]);
  equal((await rowsOf("{ q(func: has(age)) @groupby(age) { count(uid) } }")).length, 2);
  equal(await rowsOf("{ q(func: has(age)) { count(uid) } }"), [{ count: 3 }]);
  equal(await rowsOf("{ var(func: has(age)) { a as age } q() { max(val(a)) } }"), [{ "max(val(a))": 42 }]);
  equal(await rowsOf("{ q(func: uid(0x10)) @normalize { n: name boss { b: name } } }"), [{ b: "\u015eule", n: "Ada" }]);
  equal((await rowsOf("{ q(func: uid(0x10)) @recurse(depth: 3) { name friend } }")).length, 1);
  const paths = await rowsOf("{ path as shortest(from: 0x10, to: 0x12) { friend } q(func: uid(path)) { name } }");
  equal(paths.map(({ block }) => block).toSorted(), ["_path_", "q", "q"]);
  equal((await rowsOf("{ q(func: uid(0x10)) { name @facets } }"))[0], { "name|origin": "made up", name: "Ada" });
  must((await rowsOf("schema {}")).length > 20, "the whole schema has a row for each predicate and type");
});

await check("every row of a long result comes once, page by page", async () => {
  const text = `{ q(func: has(number), orderasc: number, first: ${input.numbers}) { number } }`;
  const found: number[] = [];
  for (let more = true; more;) {
    // oxlint-disable-next-line no-await-in-loop -- each page goes on from the one before it.
    const { rows } = await read(handle, text, { limit: 201, offset: found.length });
    more = rows.length === 201;
    found.push(...rows.slice(0, 200).map(({ number }) => Number(number)));
  }
  equal(
    found,
    Array.from({ length: input.numbers }, (_, at) => at + 1),
  );
});

await check("an ordered block that was cut at 1,000 says so, and one with first does not", async () => {
  const warningsOf = async (text: string) => (await read(handle, text)).warnings.map((each) => each.slice(0, 40));
  const CUT = ["Dgraph gives at most 1,000 nodes to an o"];
  equal(await warningsOf("{ q(func: has(number), orderasc: number) { number } }"), CUT);
  equal(await warningsOf("{ q(func: has(number), orderasc: number) { count(uid) } }"), CUT);
  equal(await warningsOf("{ q(func: has(number), orderasc: number) { total: Count(uid) } }"), CUT);
  equal(await warningsOf("{ q(func: has(number), orderasc: number, first: 1200) { number } }"), []);
  // A value of a thousand is no count.
  equal(await warningsOf("{ q(func: between(number, 998, 1002), orderasc: number) { number } }"), []);
});

await check("a name Dgraph does not know is told, also one in a filter", async () => {
  const { rows, warnings } = await read(handle, "{ q(func: has(age)) @filter(has(agee)) { age nope } }");
  equal(rows, []);
  must(warnings[0]?.startsWith("Dgraph knows no predicates agee, nope for this user") === true, warnings.join());
});

await check("a fault in the text is told with its place", async () => {
  const cases = [
    ["{\n  q(func: has(name)) {\n    name )\n  }\n}", "Line 3, column 10: "],
    ["\n{\r\n  q(func: foo(name)) { name }\r\n}", "Line 3, column 9: "],
    ['{ q(func: eq(name, "\u00e9\u00e9\u{1f600}")) { name ) }', "Line 1, column 36: "],
    ["{ q(func: eq(height, 1)) { uid } }", "Predicate height is not indexed."],
    // What Dgraph repeats of the text is not taken for a refusal of its own.
    ['{ q(func: eq(name, "invalid username or password")) { name )', "Line 1, column 60: "],
    ['{ q(func: eq(age, "code = Unauthenticated")) { name } }', "Got error: strconv.ParseInt: "],
  ] as const;
  for (const [text, start] of cases) {
    // oxlint-disable-next-line no-await-in-loop -- one query after another.
    const said = await refusal(read(handle, text));
    must(said.startsWith(start), `${said} does not begin with ${start}`);
  }
});

const WRITES = [
  '{ set { <0x10> <name> "X" . } }',
  "{ delete { <0x10> * * . } }",
  'mutation { set { <0x10> <name> "X" . } }',
  '{ q(func: has(name)) { uid } } mutation { set { <0x10> <name> "X" . } }',
  'upsert { query { q(func: eq(name, "Ada")) { v as uid } } mutation { set { uid(v) <name> "X" . } } }',
  'upsert { query { q(func: eq(name, "Ada")) { v as uid } } mutation @if(eq(len(v), 1)) { delete { uid(v) * * . } } }',
  "schema { name: int . }",
  "mutation { dropall {} }",
  '{"drop_all": true}',
  '{"drop_attr": "name"}',
  '{"set": [{"uid":"0x10","name":"X"}]}',
  'mutation { updateGQLSchema(input: { set: { schema: "type A { id: ID! }" }}) { gqlSchema { schema } } }',
];

await check("no text that writes is taken", async () => {
  for (const text of WRITES) {
    // oxlint-disable-next-line no-await-in-loop -- one text after another.
    await refusal(read(handle, text));
  }
});

await check("the health, the overview and the cautions are those of the server", async () => {
  const { description, roundTripMs } = note(await impl.health(handle, context()));
  equal([description, roundTripMs >= 0], [`Dgraph v${input.version}`, true]);
  equal(note(await impl.testConnection.check(handle, context())).cautions, []);
  const { overview } = await panel(handle, "overview");
  equal([overview.version, overview.tableCount], [`v${input.version}`, 3]);
  const figures = overview.metrics.map(({ id }: { id: string }) => id);
  must(
    ["types", "predicates", "memory", "pending"].every((id) => figures.includes(id)),
    figures.join(),
  );
  // Nothing here is large enough for Dgraph to measure it, which is the sentence of a young server.
  must((await refusal(panel(handle, "tables"))).startsWith("Dgraph has measured no size yet."), "the sizes");
});

if (input.ca === undefined)
  await check("a cancel ends the query on the server", async () => {
    // Asked of the server itself, whose own figures tell what it has at work.
    const pending = async (): Promise<number> => {
      const metrics = await (await fetch(`http://127.0.0.1:${input.port}/debug/prometheus_metrics`)).text();
      return Number(/^dgraph_pending_queries_total\S* (\S+)$/m.exec(metrics)?.[1]);
    };
    // Each block waits for the one before, which takes seconds together, and none keeps more than its nodes.
    const step = (at: number): string =>
      `b${at} as var(func: has(number)) @filter(uid(${at === 0 ? "0x1000" : `b${at - 1}`}) OR ge(number, 5)) { uid }`;
    const steps = Array.from({ length: 1_500 }, (_, at) => step(at));
    const slow = `{ ${steps.join(" ")} q(func: uid(b${steps.length - 1}), first: 1) { uid } }`;
    const before = await pending();
    const rest = refusal(read(handle, slow, { unlimited: true }, "slow"));
    await pause(700);
    const during = await pending();
    equal(await impl.console.cancel(handle, { runId: "slow" }, context()), { cancelled: true });
    equal(await rest, "The request was cancelled.");
    await pause(700);
    equal([during - before, (await pending()) - before], [1, 0]);
  });

if (input.password !== undefined) {
  await check("a user sees what the rights give, and is told what is left out", async () => {
    const ann = await open({ user: "ann", password: input.users.ann });
    equal(await namesOf(ann, "predicate"), ["name"]);
    const { rows, warnings } = await read(ann, "{ q(func: uid(0x10)) { name age } }");
    equal(rows, [{ name: "Ada" }]);
    must(warnings[0]?.startsWith("Dgraph knows no predicate age for this user") === true, warnings.join());
    equal(await refusal(panel(ann, "tables")), "Only a guardian of the cluster may read the sizes of the predicates.");
    must((await panel(ann, "overview")).overview.metrics.length >= 4, "the overview of a user");
    await impl.close(ann, context());
    const nora = await open({ user: "nora", password: input.users.nora });
    equal(
      note(await impl.testConnection.check(nora, context())).cautions.map(({ id }: { id: string }) => id),
      ["nothing-to-read"],
    );
    await impl.close(nora, context());
  });

  await check("a token that runs out between two pages and before the tree is replaced", async () => {
    const text = "{ q(func: has(number), first: 30) { number } }";
    const signIns = () => log.filter(({ target }) => target === "POST /admin").length;
    const first = await read(handle, text, { limit: 10, offset: 0 });
    const before = signIns();
    await pause((input.tokenSeconds + 2) * 1_000);
    const second = await read(handle, text, { limit: 10, offset: 10 });
    equal(new Set([...first.rows, ...second.rows].map(({ number }) => number)).size, 20);
    equal(signIns() - before, 1);
    await pause((input.tokenSeconds + 2) * 1_000);
    const answers = await Promise.all([
      namesOf(handle, "type"),
      tree(handle, { action: "count" }),
      namesOf(handle, "edge"),
    ]);
    equal([answers[0].length, answers[2].length, signIns() - before], [3, 3, 2]);
  });
}

await impl.close(handle, context());
handle = undefined;

if (input.ca === undefined) {
  await check("every request was one of the closed table, and a query always one that only reads", async () => {
    const targets = [...new Set(log.map(({ target }) => target))].filter((each) => !each.includes("/graph/"));
    const allowed = [
      "POST /query?ro=true",
      "POST /admin",
      "GET /health",
      "GET /state",
      "GET /debug/prometheus_metrics",
    ];
    equal(
      targets.filter((each) => !allowed.includes(each)),
      [],
    );
    const logins = log.filter(({ target }) => target.endsWith("/admin")).map(({ text }) => JSON.parse(text).query);
    must(new Set(logins).size <= 1, "one text is sent to /admin");
    console.log(`#     ${log.length} requests, ${logins.length} sign-ins`);
  });
}

await check("no credential stands in an answer or a failure", async () => {
  // The password of groot is a word that a sentence may hold.
  const secrets = [input.token, input.users.ann, input.users.nora, "no-such-password", ...issued].filter(
    (each) => each !== undefined,
  );
  for (const secret of secrets) must(!seen.some((text) => text.includes(secret)), "a credential was shown");
  console.log(`#     ${secrets.length} credentials, ${seen.length} answers`);
});

proxy.close();
proxy.closeAllConnections();
console.log(`# ${passed} passed, ${failed} failed`);
process.exitCode = failed === 0 ? 0 : 1;
