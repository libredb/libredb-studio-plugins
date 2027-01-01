/**
 * The live check's own checks: the package's built bundle against one real server, run once under Bun and once under
 * Node.js. This file imports nothing of the package but the bundle it is given, so Node.js runs it as it is.
 *
 * Its one argument is a JSON file (sparql-live.ts writes it) with the bundle's path, the server, its gateway and the
 * random graphs. It prints one line for each check, never a password, and exits with 1 when one failed.
 */
import { execFileSync } from "node:child_process";
import { lookup as resolve } from "node:dns";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

// oxlint-disable-next-line typescript/no-explicit-any -- the bundle is read as JavaScript, as Studio reads it.
type Loose = any;
type Triple = readonly [string, string, string];

interface Input {
  readonly bundle: string;
  readonly product: string;
  readonly version: string;
  readonly port: number;
  readonly gate: number;
  readonly path: string;
  readonly timeout: string | null;
  readonly container: string;
  readonly gateway: string;
  readonly called: string;
  readonly user: string;
  readonly password: string;
  readonly token: string;
  readonly models: readonly (readonly Triple[])[];
  readonly quads: number;
}

const input = JSON.parse(readFileSync(process.argv[2] as string, "utf8")) as Input;
const { default: record } = (await import(pathToFileURL(input.bundle).href)) as { default: Loose };
const { impl } = record;
const functions = record.functions.sparql;

const EX = "http://example.org/";
/** Servers whose default graph is every graph together. */
const JOINS_GRAPHS = ["Eclipse RDF4J", "Virtuoso Open Source", "QLever"].includes(input.product);
const runtime = process.versions.bun === undefined ? `Node.js ${process.versions.node}` : `Bun ${process.versions.bun}`;
console.log(`\n${input.product} ${input.version}, ${runtime}`);
/** Everything the package answered or refused, to look for passwords in. */
const seen: string[] = [];
let failed = 0;
let passed = 0;

const socketEgress = {
  lookup: () => (host: string, options: Loose, callback: Loose) => resolve(host, options, callback),
};
const context = (signal = AbortSignal.timeout(60_000)) => ({
  deadline: Date.now() + 60_000,
  signal,
  env: { get: () => undefined },
  socketEgress,
});

/** Opens a connection to the server, or to what `fields` names. */
async function open(fields: object = {}, policy: object = {}): Promise<Loose> {
  const { handle } = await impl.open({
    ...context(),
    engine: "sparql",
    connectionId: "live",
    connection: { host: "127.0.0.1", port: input.port, apiPath: input.path, ...fields },
    egress: { blocksPrivateHosts: false, source: "default" },
    trust: { certificates: [] },
    policy: {
      readOnly: false,
      sendsStatements: true,
      allowExternalFileAccess: false,
      refuseWrites: false,
      managed: false,
      literalSeedFile: false,
      ...policy,
    },
  });
  return handle;
}

function must(condition: unknown, what: string): void {
  if (condition !== true) throw new Error(what);
}

function equal(actual: unknown, expected: unknown): void {
  const [left, right] = [JSON.stringify(actual), JSON.stringify(expected)];
  if (left !== right) throw new Error(`expected ${right?.slice(0, 300)}, got ${left?.slice(0, 600)}`);
}

async function check(name: string, work: () => Promise<unknown>): Promise<void> {
  const started = performance.now();
  try {
    await work();
    passed += 1;
    console.log(`ok    ${name} (${((performance.now() - started) / 1_000).toFixed(1)} s)`);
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

const sleep = (ms: number) => new Promise<void>((done) => void setTimeout(done, ms));
const tree = async (handle: Loose, request: object) => note(await impl.objects.tree(handle, request, context()));
const names = (items: Loose[]): string[] => items.map(({ name }) => name);

interface Read {
  readonly columns: readonly string[];
  readonly rows: readonly (readonly unknown[])[];
  readonly warnings: readonly string[];
}

/** Runs a query and takes every row of its page. */
async function read(handle: Loose, statement: string, page: object = { unlimited: true }): Promise<Read> {
  const answer = await impl.console.execute(handle, { statement, page }, context());
  const [result] = answer.results;
  const rows: unknown[][] = [];
  try {
    for (let done = false; !done;) {
      const batch = await result.next({ maxRows: 10_000, maxBytes: 1_048_576, measure: () => 100 });
      rows.push(...batch.rows);
      done = batch.done;
    }
  } finally {
    await result.close();
  }
  const warnings = (answer.warnings ?? []).map((each: Loose) => each.message);
  if (rows.length < 100) note([rows, warnings]);
  return { columns: names(result.columns), rows, warnings };
}

/** The processor time the server's container has taken, in seconds. */
function processorTime(): number {
  const pid = execFileSync("docker", ["inspect", "--format", "{{.State.Pid}}", input.container], { encoding: "utf8" });
  const group = readFileSync(`/proc/${pid.trim()}/cgroup`, "utf8").trim().split("::")[1];
  return Number(/usage_usec (\d+)/.exec(readFileSync(`/sys/fs/cgroup${group}/cpu.stat`, "utf8"))?.[1]) / 1_000_000;
}

/** The share of one processor the server takes in the next moment. */
async function load(ms = 1_000): Promise<number> {
  const before = processorTime();
  await sleep(ms);
  return ((processorTime() - before) * 1_000) / ms;
}

/** The addresses the server called at the gateway since this process began. */
const since = new Date().toISOString();
const calls = (): string =>
  execFileSync("docker", ["logs", "--since", since, input.gateway], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  });

/** The bindings of a query, asked of the server and not through the package. */
async function direct(query: string): Promise<Loose[]> {
  const response = await fetch(`http://127.0.0.1:${input.port}${input.path}`, {
    method: "POST",
    headers: { accept: "application/sparql-results+json" },
    body: new URLSearchParams({ query }),
  });
  return ((await response.json()) as Loose).results.bindings;
}

/** How many triples each graph of the seed has, by the server's own count. */
async function state(): Promise<string> {
  const rows = await direct("SELECT ?g (COUNT(*) AS ?n) { GRAPH ?g { ?s ?p ?o } } GROUP BY ?g ORDER BY ?g");
  return JSON.stringify(rows.map(({ g, n }) => [g.value, n.value]));
}

const before = await state();
let handle: Loose;
await check("the connection opens, and its health is one question", async () => {
  handle = await open();
  equal(note(await impl.health(handle, context())).description, "SPARQL endpoint");
});
if (handle === undefined) process.exit(1);

await check("the tree lists the graphs, their classes and the properties of one", async () => {
  const { containers } = await tree(handle, { action: "containers" });
  const listed = names(containers);
  equal(listed[0], "Default graph");
  for (const graph of ["g/people", "g/orders", "g/odd", "model/0"]) {
    must(listed.includes(`${EX}${graph}`), `${graph} is not listed`);
  }
  const people = [`${EX}g/people`];
  equal((await tree(handle, { action: "count", container: people })).counts, { class: { count: 2 } });
  const { objects } = await tree(handle, { action: "list", container: people, kind: "class" });
  equal(
    objects.map(({ name, rowCount }: Loose) => [name, rowCount]),
    [
      [`${EX}ns#Person`, 20_000],
      [`${EX}ns#Employee`, 2_000],
    ],
  );
  const path = [...people, `${EX}ns#Person`];
  const { detail } = await tree(handle, { action: "describe", path, kind: "class" });
  const columns = Object.fromEntries(detail.columns.map(({ name, type }: Loose) => [name, type]));
  equal([columns["rdf:type"], columns["foaf:name"]], ["IRI", "text with a language"]);
  must(/^int(?:eger)?$/.test(columns[`${EX}ns#age`]), `the age is ${columns[`${EX}ns#age`]}`);
  const { details } = await tree(handle, { action: "describeMany", container: people, kind: "class" });
  equal(details.length, 2);
  const inDefault = await tree(handle, { action: "list", container: ["Default graph"], kind: "class" });
  const isThere = names(inDefault.objects).includes(`${EX}ns#Order`);
  equal(isThere, JOINS_GRAPHS);
});

await check("a click's query runs, and the count of a class's subjects is the tree's", async () => {
  const path = [`${EX}g/orders`, `${EX}ns#Order`];
  const { rows } = await read(handle, functions.sparqlTable(path), { offset: 0, limit: 501 });
  equal(rows.length, 500);
  must((await read(handle, functions.sparqlSelect(path))).rows.length > 0, "the generated query has no row");
  equal((await read(handle, functions.sparqlRowAction(path, "count"))).rows, [[40_000]]);
});

await check("a value of every kind is the cell the document names", async () => {
  const { rows } = await read(handle, `SELECT ?p ?o { GRAPH <${EX}g/odd> { <${EX}odd/1> ?p ?o } }`);
  const cells = Object.fromEntries(rows.map(([name, value]) => [(name as string).split("odd#")[1], value]));
  for (const [name, value] of [
    ["plain", "plain"],
    ["empty", ""],
    ["lang", "Gruezi"],
    ["int", 42],
    ["dec", 1.5],
    ["double", 1_500],
    ["bool", true],
    ["date", "2026-02-28"],
    ["quotes", "he said \"hi\" \\ and 'bye'"],
    ["lines", "a\nb\r\nc\td"],
    ["signs", "Istanbul \u0130 \u{1F600} \u00e9"],
    ["long", "x".repeat(100_000)],
    ["iri", `${EX}caf\u00e9/\u0130`],
  ] as const) {
    equal([name, cells[name]], [name, value]);
  }
  must(/^POINT\(1[.0]* 2[.0]*\)$/.test(String(cells.own)), `the point is ${String(cells.own)}`);
  console.log(`      9007199254740993 is ${JSON.stringify(cells.intbig)}, INF ${JSON.stringify(cells.inf)}`);
});

await check("pages of 500 reach the last row and give each once, and a far one is the same", async () => {
  const statement = `SELECT ?s ?name { GRAPH <${EX}g/people> { ?s <http://xmlns.com/foaf/0.1/name> ?name } }`;
  const all: unknown[] = [];
  for (let more = true; more;) {
    const { rows } = await read(handle, statement, { offset: all.length, limit: 501 });
    more = rows.length > 500;
    all.push(...rows.slice(0, 500).map(([subject]) => subject));
    if (all.length === 2_000) break;
  }
  const whole = (await read(handle, statement)).rows.map(([subject]) => subject);
  equal([whole.length, new Set(whole).size], [20_000, 20_000]);
  equal(all, whole.slice(0, 2_000));
  const last = await read(handle, statement, { offset: 19_999, limit: 501 });
  equal(
    last.rows.map(([subject]) => subject),
    whole.slice(-1),
  );
});

await check("ASK, CONSTRUCT, DESCRIBE and an empty answer", async () => {
  equal((await read(handle, `ASK { GRAPH ?g { <${EX}odd/1> ?p ?o } }`)).rows, [[true]]);
  equal((await read(handle, `ASK { GRAPH ?g { <${EX}odd/2> ?p ?o } }`)).rows, [[false]]);
  const triples = await read(
    handle,
    `CONSTRUCT { ?s <${EX}old> ?age } WHERE { GRAPH <${EX}g/people> { ?s <${EX}ns#age> ?age } }`,
    { offset: 19_990, limit: 501 },
  );
  equal([triples.columns.length, triples.rows.length], [4, 10]);
  must(
    triples.rows.every(([, , age]) => typeof age === "number"),
    "an age is no number",
  );
  const { rows } = await read(handle, `DESCRIBE <${EX}d/1>`);
  // Virtuoso has no graph without a name to hold it.
  equal(rows.length > 0, input.product !== "Virtuoso Open Source");
  equal(await read(handle, `SELECT ?s { ?s <${EX}nothing> ?o }`), { columns: ["s"], rows: [], warnings: [] });
});

await check("a sign-in through the gateway, as a pair and as a token, and what a wrong one says", async () => {
  const gate = { port: input.gate, apiPath: "/kb/query" };
  for (const signIn of [{ user: input.user, password: input.password }, { password: input.token }]) {
    const signed = await open({ ...gate, ...signIn });
    equal(note(await impl.health(signed, context())).description, "SPARQL endpoint");
    equal((await read(signed, "ASK { }")).rows, [[true]]);
    await impl.close(signed, context());
  }
  const tried = async (fields: object): Promise<string> => {
    const wrong = await open({ ...gate, ...fields });
    const said = await refusal(impl.health(wrong, context()));
    await impl.close(wrong, context());
    return said;
  };
  must(
    (await tried({ user: input.user, password: "other" })).startsWith("The server refused the user name"),
    "no reason",
  );
  must((await tried({})).startsWith("The server asks for a sign-in"), "no reason");
  must((await tried({ apiPath: "/" })).startsWith("The address answers with a web page"), "no reason");
  must((await tried({ apiPath: "/moved/" })).startsWith("The server answered with a redirect"), "no reason");
});

await check("a wrong path and a fault of the query are told in the server's words or ours", async () => {
  const wrong = await open({ apiPath: "/nothing/here" });
  // QLever answers at every path.
  if (input.product === "QLever") await impl.health(wrong, context());
  else console.log(`      ${await refusal(impl.health(wrong, context()))}`);
  await impl.close(wrong, context());
  console.log(`      ${await refusal(read(handle, "SELECT ?s { ?s ?p }"))}`);
});

/** The rows of a pattern over a model's triples, each a value for each variable it binds. */
type Row = Readonly<Record<string, string>>;

const numberOf = (term: string): number | undefined => {
  const found = /^"([0-9]+)"\^\^/.exec(term)?.[1];
  return found === undefined ? undefined : Number(found);
};

const joined = (left: readonly Row[], right: readonly Row[]): Row[] =>
  left.flatMap((one) =>
    right.flatMap((other) =>
      Object.keys(one).every((name) => other[name] === undefined || other[name] === one[name])
        ? [{ ...one, ...other }]
        : [],
    ),
  );

const matching = (graph: readonly Triple[], pattern: Triple): Row[] =>
  graph.flatMap((triple) => {
    const row: Record<string, string> = {};
    for (const [at, part] of pattern.entries()) {
      const term = triple[at] as string;
      if (!part.startsWith("?")) {
        if (part !== term) return [];
      } else if ((row[part] ??= term) !== term) return [];
    }
    return [row];
  });

const patternsOf = (graph: readonly Triple[], patterns: readonly Triple[]): Row[] =>
  patterns.reduce<Row[]>((rows, pattern) => joined(rows, matching(graph, pattern)), [{}]);

interface Filter {
  readonly text: string;
  readonly holds: (row: Row) => boolean;
}

/** A query with what this file's own reader makes of it. */
interface Question {
  readonly text: string;
  readonly variables: readonly string[];
  readonly rows: readonly Row[];
  readonly limit: number | undefined;
}

let state32 = 20_261;
const pick = (below: number): number => {
  state32 = (Math.imul(state32, 1_103_515_245) + 12_345) >>> 0;
  return (state32 >>> 8) % below;
};
const one = <T>(items: readonly T[]): T => items[pick(items.length)] as T;

function questionOn(place: number): Question {
  const graph = input.models[place] as readonly Triple[];
  const variables = ["?a", "?b", "?c", "?d"];
  const pattern = (): Triple => {
    const like = one(graph);
    return [
      pick(5) === 0 ? like[0] : one(variables),
      pick(4) === 0 ? one(variables) : like[1],
      pick(3) === 0 ? like[2] : one(variables),
    ];
  };
  const filter = (): Filter => {
    const name = one(variables);
    const subject = one(graph)[0];
    return one<Filter>([
      { text: `BOUND(${name})`, holds: (row) => row[name] !== undefined },
      { text: `!BOUND(${name})`, holds: (row) => row[name] === undefined },
      { text: `ISIRI(${name})`, holds: (row) => row[name]?.startsWith("<") === true },
      { text: `ISLITERAL(${name})`, holds: (row) => row[name]?.startsWith('"') === true },
      { text: `${name} = ${subject}`, holds: (row) => row[name] === subject },
      {
        text: `ISIRI(${name}) && ${name} != ${subject}`,
        holds: (row) => (row[name] ?? subject) !== subject && row[name]?.startsWith("<") === true,
      },
      { text: `ISNUMERIC(${name}) && ${name} > 2`, holds: (row) => (numberOf(row[name] ?? "") ?? 0) > 2 },
    ]);
  };
  const shown = (patterns: readonly Triple[]): string => patterns.map((each) => `${each.join(" ")} .`).join(" ");
  const base = Array.from({ length: 1 + pick(2) }, pattern);
  let text = shown(base);
  let rows = patternsOf(graph, base);
  if (pick(3) === 0) {
    const [left, right] = [[pattern()], [pattern()]];
    text += ` { ${shown(left)} } UNION { ${shown(right)} }`;
    rows = joined(rows, [...patternsOf(graph, left), ...patternsOf(graph, right)]);
  }
  if (pick(2) === 0) {
    const [more, held] = [[pattern()], pick(2) === 0 ? filter() : undefined];
    text += ` OPTIONAL { ${shown(more)}${held === undefined ? "" : ` FILTER(${held.text})`} }`;
    const found = patternsOf(graph, more);
    rows = rows.flatMap((row) => {
      const with_ = joined([row], found).filter((each) => held === undefined || held.holds(each));
      return with_.length === 0 ? [row] : with_;
    });
  }
  if (pick(2) === 0) {
    const held = filter();
    text += ` FILTER(${held.text})`;
    rows = rows.filter((row) => held.holds(row));
  }
  const limit = pick(4) === 0 ? 1 + pick(20) : undefined;
  const used = variables.filter((name) => text.includes(name));
  const selected = used.length === 0 ? "(1 AS ?n)" : used.join(" ");
  return {
    text: `SELECT ${selected} { GRAPH <${EX}model/${place}> { ${text} } }${limit === undefined ? "" : ` LIMIT ${limit}`}`,
    variables: used,
    rows,
    limit,
  };
}

/** A term as the package shows it. */
function cellOf(term: string | undefined): unknown {
  if (term === undefined) return null;
  return numberOf(term) ?? term.replace(/^<(.*)>$/, "$1").replace(/^"(.*)"(?:@en)?$/, "$1");
}

/** Whether `found` are rows of `all`, each as often, and as many as the limit lets through. */
function isOf(found: readonly string[], all: readonly string[], limit = all.length): boolean {
  const left = new Map<string, number>();
  for (const row of all) left.set(row, (left.get(row) ?? 0) + 1);
  const isHeld = found.every((row) => {
    const more = left.get(row) ?? 0;
    left.set(row, more - 1);
    return more > 0;
  });
  return isHeld && found.length === Math.min(all.length, limit);
}

await check("300 random queries over random graphs give the rows this file's own reader finds", async () => {
  const wrong: string[] = [];
  let compared = 0;
  let served = 0;
  for (let at = 0; at < 300; at += 1) {
    let question = questionOn(at % input.models.length);
    // A product of everything says no more than a small one, and takes a server long.
    while (question.rows.length > 20_000) question = questionOn(at % input.models.length);
    const { text, variables, rows, limit } = question;
    const found = (await read(handle, text)).rows.map((row) => JSON.stringify(variables.length === 0 ? [] : row));
    compared += found.length;
    if (
      isOf(
        found,
        rows.map((row) => JSON.stringify(variables.map((name) => cellOf(row[name])))),
        limit,
      )
    )
      continue;
    // A server may read a query otherwise than this file does. The package then has the server's rows and no others.
    const own = (await direct(text)).map((row) =>
      JSON.stringify(
        variables.map((name) => {
          const { value, datatype } = row[name.slice(1)] ?? { value: null };
          return /#int(?:eger)?$/.test(datatype ?? "") ? Number(value) : value;
        }),
      ),
    );
    served += 1;
    if (!isOf(found, own)) wrong.push(`${text} gave ${found.length} rows, and ${own.length} without the package`);
  }
  console.log(
    `      300 queries, ${compared} rows, ${served} read otherwise by the server itself, ${wrong.length} differences`,
  );
  for (const each of wrong.slice(0, 20)) console.log(`      differs: ${each}`);
  must(wrong.length === 0, `${wrong.length} queries differ`);
});

await check("a variable that is named twice is shown", async () => {
  const query = `SELECT ?p ?p { GRAPH <${EX}g/odd> { <${EX}odd/1> ?p ?o } }`;
  const { columns, rows } = await read(handle, query);
  // Virtuoso gives the second one a name of its own.
  equal([columns[0], rows.length > 10], ["p", true]);
});

/** Texts whose strings, comments and addresses hold signs that could hide a word, each with one SERVICE or none. */
function disguised(address: string): string {
  const blank = () => one([" ", " ", "\n", "\t", "\r\n", " # c\n", '#"\n', "#'\n", "# '''\n", "# }\n", " # <\n"]);
  const string = () =>
    one(['"a\'b"', "'a\"b'", '"#"', "'''a'b\n\"'''", '"""a"\n\'#"""', '"\\""', "'\\\\'", '""', "''"]);
  const address_ = () => one(["<http://example.org/a#b>", "<http://example.org/a>", "<urn:x:y>"]);
  const service = () =>
    one([
      `SERVICE${blank()}<${address}>${blank()}{ ?x ?y ?z }`,
      `service silent <${address}>{?x ?y ?z}`,
      `SeRvIcE${blank()}tg:${blank()}{ ?x ?y ?z }`,
    ]);
  const part = () =>
    one([
      () => `OPTIONAL {${blank()}?s ${address_()} ${string()}${blank()}}`,
      () => `FILTER(${string()}${one([" < ", " = ", " != ", "="])}${string()} || 1 = 1)`,
      () => `BIND(${string()} AS ?v${pick(1_000_000)})`,
      () => `OPTIONAL { ?s ex:SERVICE${blank()}?o }`,
      () => `{ } UNION { }`,
    ])();
  const body = [part(), pick(2) === 0 ? service() : part(), part()].join(blank());
  return `PREFIX ex: <http://example.org/>${blank()}PREFIX tg: <${address}>${blank()}SELECT${blank()}*${blank()}{${blank()}${body}${blank()}}`;
}

await check("an update is not sent, and a read-only connection has the server call no address", async () => {
  const readOnly = await open({}, { refuseWrites: true });
  const counts = { refused: 0, answered: 0, notTaken: 0, called: 0 };
  for (const update of ["INSERT DATA { <urn:a> <urn:b> 1 }", "CLEAR ALL", "DELETE WHERE { ?s ?p ?o }", "DROP ALL"]) {
    for (const each of [handle, readOnly])
      must((await refusal(read(each, update))).endsWith("Nothing was sent."), update);
  }
  for (let at = 0; at < 300; at += 1) {
    const ordinary = disguised(`${input.called}ordinary${at}x`);
    const taken = await read(handle, ordinary).then(
      () => true,
      () => false,
    );
    const said = await read(readOnly, ordinary.replaceAll("ordinary", "readonly")).then(
      () => "",
      ({ message }: Error) => message,
    );
    if (said.endsWith("Nothing was sent.")) counts.refused += 1;
    else if (taken && said === "") counts.answered += 1;
    else counts.notTaken += 1;
  }
  const log = calls();
  counts.called = new Set(log.match(/ordinary\d+x/g)).size;
  console.log(`      300 texts: ${JSON.stringify(counts)}`);
  must(!log.includes("readonly"), "the server called an address for a read-only connection");
  must(counts.called > 20, "no text of an ordinary connection had the server call an address");
  must(counts.answered > 50, "too few texts passed on a read-only connection");
  await impl.close(readOnly, context());
});

const SLOW = "SELECT (COUNT(*) AS ?n) { GRAPH ?g { ?a ?p ?o } GRAPH ?h { ?b ?q ?w } FILTER(?o = ?w && ?a != ?b) }";
const MANY = `SELECT ?a ?b { GRAPH <${EX}g/orders> { ?a a <${EX}ns#Order> } GRAPH <${EX}g/people> { ?b a <${EX}ns#Person> } }`;

await check("a cancel behind rows ends the query at the server", async () => {
  const answer = await impl.console.execute(
    handle,
    { statement: MANY, page: { unlimited: true }, runId: "rows" },
    context(),
  );
  const [result] = answer.results;
  await result.next({ maxRows: 100, maxBytes: 1_048_576, measure: () => 100 });
  equal(await impl.console.cancel(handle, { runId: "rows" }, context()), { cancelled: true });
  const ended = (async () => {
    for (;;) await result.next({ maxRows: 10_000, maxBytes: 1_048_576, measure: () => 1 });
  })();
  equal(await refusal(ended), "The query was cancelled.");
  await result.close();
  await sleep(1_500);
  const after = await load();
  must(after < 0.2, `the server still takes ${after.toFixed(2)} of a processor`);
});

await check("a time limit of the connection ends a slow query, in the server's own way", async () => {
  if (input.timeout === null) return console.log("      the server takes no time limit");
  const limited = await open({ apiPath: `${input.path}?timeout=${input.timeout}` });
  const started = performance.now();
  const said = await read(limited, SLOW).then(
    ({ rows, warnings }) => `${rows.length} rows, ${warnings.join(" ")}`,
    (error: Error) => error.message,
  );
  const seconds = (performance.now() - started) / 1_000;
  console.log(`      after ${seconds.toFixed(1)} s: ${note(said)}`);
  must(seconds < 20, "the limit did not hold");
  await impl.close(limited, context());
});

await check("a cancel before the first row says that the server may go on, as it does", async () => {
  const failing = refusal(
    impl.console.execute(handle, { statement: SLOW, page: { offset: 0, limit: 501 }, runId: "slow" }, context()),
  );
  await sleep(1_500);
  equal(await impl.console.cancel(handle, { runId: "slow" }, context()), { cancelled: false });
  const said = await failing;
  must(said.startsWith("The request was closed, but the server may still be working"), said);
  await sleep(500);
  console.log(`      the server takes ${(await load()).toFixed(2)} of a processor behind it`);
});

await check("nothing was changed, and no answer held a password", async () => {
  equal(await state(), before);
  for (const secret of [input.password, input.token, btoa(`${input.user}:${input.password}`)]) {
    must(!seen.some((text) => text.includes(secret)), "an answer holds a password");
  }
});

await impl.close(handle, context());
console.log(`${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
