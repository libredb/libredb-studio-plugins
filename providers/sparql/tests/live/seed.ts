/**
 * What the live check's servers hold: people, orders, a small vocabulary, a value of every kind, a few triples of the
 * default graph, and small random graphs that the checks also read by a reader of their own.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isql, type Server } from "./stack";

const EX = "http://example.org/";
const XSD = "http://www.w3.org/2001/XMLSchema#";
const TYPE = "<http://www.w3.org/1999/02/22-rdf-syntax-ns#type>";
const LABEL = "<http://www.w3.org/2000/01/rdf-schema#label>";

const ex = (name: string): string => `<${EX}${name}>`;
const literal = (value: string, type?: string): string =>
  `${JSON.stringify(value)}${type === undefined ? "" : `^^<${XSD}${type}>`}`;

/** A generator with a seed, so every run reads the same data. */
function random(seed: number): (below: number) => number {
  let state = seed;
  return (below) => {
    state = (Math.imul(state, 1_103_515_245) + 12_345) >>> 0;
    return (state >>> 8) % below;
  };
}

export const PEOPLE = 20_000;
export const ORDERS = 40_000;

/** One value of every kind, by the name of its property. */
const ODD: Readonly<Record<string, string>> = {
  plain: literal("plain"),
  empty: literal(""),
  lang: '"Gruezi"@de-CH',
  int: literal("42", "integer"),
  intbig: literal("9007199254740993", "integer"),
  dec: literal("1.50", "decimal"),
  double: literal("1.5E3", "double"),
  inf: literal("INF", "double"),
  bool: literal("true", "boolean"),
  date: literal("2026-02-28", "date"),
  dt: literal("2026-02-28T23:59:59Z", "dateTime"),
  own: '"POINT(1 2)"^^<http://www.opengis.net/ont/geosparql#wktLiteral>',
  quotes: literal("he said \"hi\" \\ and 'bye'"),
  lines: literal("a\nb\r\nc\td"),
  signs: literal("Istanbul \u0130 \u{1F600} \u00e9"),
  long: literal("x".repeat(100_000)),
  iri: ex("caf\u00e9/\u0130"),
};

type Triple = readonly [string, string, string];

/** Small graphs, whose triples the checks read on their own. */
function models(): readonly (readonly Triple[])[] {
  const pick = random(11);
  const objects = [
    ...Array.from({ length: 10 }, (_, at) => ex(`m/s${at}`)),
    ...Array.from({ length: 6 }, (_, at) => literal(`${at}`, "integer")),
    ...["a", "b", "1", ""].map((each) => literal(each)),
    '"a"@en',
  ];
  return Array.from({ length: 6 }, (_, graph) => {
    const triples = new Map<string, Triple>();
    for (let at = 0; at < [1, 12, 40, 90, 150, 200][graph]!; at += 1) {
      const triple = [ex(`m/s${pick(10)}`), ex(`m/p${pick(4)}`), objects[pick(objects.length)]!] as const;
      triples.set(triple.join(" "), triple);
    }
    return [...triples.values()];
  });
}

export interface Seeded {
  /** The random graphs, each at `http://example.org/model/<place>`. */
  readonly models: readonly (readonly Triple[])[];
  readonly quads: number;
}

/** Writes the seed into `scratch`, where a container reads it. */
export function writeSeed(scratch: string): Seeded {
  const pick = random(7);
  const lines: string[] = [];
  const add = (graph: string, ...triples: readonly Triple[]): void => {
    for (const triple of triples) lines.push(`${triple.join(" ")} ${ex(graph)} .`);
  };
  for (let at = 0; at < PEOPLE; at += 1) {
    const person = ex(`person/${at}`);
    add(
      "g/people",
      [person, TYPE, ex("ns#Person")],
      [person, "<http://xmlns.com/foaf/0.1/name>", `"Person ${at}"@en`],
      [person, ex("ns#age"), literal(`${1 + pick(98)}`, "integer")],
    );
    if (at % 3 === 0) add("g/people", [person, ex("ns#knows"), ex(`person/${pick(PEOPLE)}`)]);
    if (at % 10 === 0) add("g/people", [person, TYPE, ex("ns#Employee")]);
  }
  for (let at = 0; at < ORDERS; at += 1) {
    const order = ex(`order/${at}`);
    add(
      "g/orders",
      [order, TYPE, ex("ns#Order")],
      [order, ex("ns#buyer"), ex(`person/${pick(PEOPLE)}`)],
      [order, ex("ns#amount"), literal(`${1 + pick(99_999)}.25`, "decimal")],
      [order, ex("ns#note"), literal("note ".repeat(1 + pick(11)))],
    );
  }
  add("g/odd", [ex("odd/1"), TYPE, ex("ns#Odd")]);
  for (const [name, value] of Object.entries(ODD)) add("g/odd", [ex("odd/1"), ex(`odd#${name}`), value]);
  const graphs = models();
  graphs.forEach((triples, at) => add(`model/${at}`, ...triples));
  mkdirSync(scratch, { recursive: true });
  writeFileSync(join(scratch, "seed.nq"), `${lines.join("\n")}\n`, { mode: 0o644 });
  const inDefault = ex("d/1");
  writeFileSync(
    join(scratch, "default.nt"),
    `${inDefault} ${TYPE} ${ex("ns#InDefault")} .\n${inDefault} ${LABEL} ${literal("only in the default graph")} .\n`,
    { mode: 0o644 },
  );
  return { models: graphs, quads: lines.length };
}

const REPOSITORY = `@prefix config: <tag:rdf4j.org,2023:config/> .
[] a config:Repository ; config:rep.id "kb" ; <http://www.w3.org/2000/01/rdf-schema#label> "kb" ;
  config:rep.impl [ config:rep.type "openrdf:SailRepository" ;
    config:sail.impl [ config:sail.type "openrdf:NativeStore" ] ] .
`;

async function send(address: string, type: string, body: string | Blob, method = "POST"): Promise<void> {
  const response = await fetch(address, {
    method,
    headers: { "content-type": type },
    body,
    signal: AbortSignal.timeout(300_000),
  });
  if (!response.ok)
    throw new Error(`the seed was refused: ${response.status} ${(await response.text()).slice(0, 300)}`);
}

/** Loads the seed in `scratch` into a server, each in its own way. QLever has read it at its start. */
export async function seed({ product, port }: Server, scratch: string): Promise<void> {
  const at = `http://127.0.0.1:${port}`;
  const [quads, triples] = [Bun.file(join(scratch, "seed.nq")), Bun.file(join(scratch, "default.nt"))];
  if (product === "Apache Jena Fuseki") {
    await send(`${at}/ds/data`, "application/n-quads", quads);
    await send(`${at}/ds/data?default`, "application/n-triples", triples);
  } else if (product === "Oxigraph") {
    await send(`${at}/store`, "application/n-quads", quads);
    await send(`${at}/store?default`, "application/n-triples", triples);
  } else if (product === "Eclipse RDF4J") {
    await send(`${at}/rdf4j-server/repositories/kb`, "text/turtle", REPOSITORY, "PUT");
    await send(`${at}/rdf4j-server/repositories/kb/statements`, "application/n-quads", quads);
    await send(`${at}/rdf4j-server/repositories/kb/statements`, "application/n-triples", triples);
  } else if (product === "Virtuoso Open Source") {
    // Its queries may use SERVICE only with this role, and the check has to see that one is not sent.
    isql('grant SPARQL_SELECT_FED to "SPARQL";\n');
    isql(
      "log_enable(2);\nDB.DBA.TTLP(file_open('/live/seed.nq'), '', 'http://example.org/g/none', 512);\ncheckpoint;\n",
    );
  }
}
