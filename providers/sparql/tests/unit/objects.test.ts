/** The tree: the queries the package writes, the graphs and classes of their answers, and how often it asks. */
import { describe, expect, test } from "bun:test";
import { SparqlError } from "../../src/errors";
import { readQuery } from "../../src/gate";
import { type Ask, ClassLists, describeClass, describeClasses, type Found, listGraphs } from "../../src/objects";
import { shownName } from "../../src/prefixes";

type Answers = (text: string) => Partial<Found> | Error | Promise<Partial<Found>>;

/** Answers queries from `answers` and records them, each held to the gate of a read-only connection. */
function asking(answers: Answers) {
  const asked: string[] = [];
  const ask: Ask = async (text) => {
    asked.push(readQuery(text, true).text);
    const answer = await answers(text);
    if (answer instanceof Error) throw answer;
    return { rows: [], isPartial: false, ...answer };
  };
  return { ask, asked };
}

const EX = "http://example.org/";
const GRAPH = `${EX}g`;
const graphs = (count: number) =>
  Array.from({ length: count }, (_, at) => ({ g: `${EX}${String(at).padStart(4, "0")}` }));
type Rows = Found["rows"];
const classes = (count: number) =>
  Array.from({ length: count }, (_, at) => ({ c: `${EX}C${at}`, n: String(count - at) }));
const refused = (kind: SparqlError["kind"], said = "No.") => new SparqlError(kind, said);

describe("the graphs", () => {
  test("stand behind the default graph, each once, by code point", async () => {
    const rows: Rows = [{ g: `${EX}b` }, { g: "b0" }, {}, { g: `${EX}a` }, { g: `${EX}B` }, { g: `${EX}a` }];
    const { ask, asked } = asking(() => ({ rows }));
    expect(await listGraphs(ask)).toEqual([
      { path: ["Default graph"], name: "Default graph", level: 0, isSessionDefault: true },
      ...["B", "a", "b"].map((each) => ({ path: [`${EX}${each}`], name: `${EX}${each}`, level: 0 })),
    ]);
    expect(asked).toEqual(["SELECT DISTINCT ?g WHERE { GRAPH ?g { ?s ?p ?o } } LIMIT 1001"]);
  });

  test.each([
    [{ rows: graphs(1_000) }, 1_001, "Default graph"],
    [{ rows: graphs(1_001) }, 1_001, "Default graph (1,000 of more named graphs are shown)"],
    [{ rows: graphs(3), isPartial: true }, 4, "Default graph (not every named graph is shown)"],
    [refused("timeout"), 1, "Default graph (the named graphs could not be listed)"],
    [refused("permission"), 1, "Default graph (the named graphs could not be listed)"],
  ])("say what their list is not", async (answer, length, name) => {
    const containers = await listGraphs(asking(() => answer).ask);
    expect(containers.length).toBe(length);
    expect(containers[0]).toMatchObject({ path: ["Default graph"], name });
  });

  test.each(["authentication", "connection", "cancelled"] as const)("are not listed without one: %s", async (kind) => {
    await expect(listGraphs(asking(() => refused(kind)).ask)).rejects.toMatchObject({ kind });
  });
});

describe("the classes", () => {
  const IN_GRAPH = `SELECT ?c (COUNT(*) AS ?n) WHERE { GRAPH <${GRAPH}> { ?s a ?c } FILTER(ISIRI(?c)) } GROUP BY ?c ORDER BY DESC(?n) LIMIT 1001`;
  const IN_DEFAULT =
    "SELECT ?c (COUNT(*) AS ?n) WHERE { ?s a ?c FILTER(ISIRI(?c)) } GROUP BY ?c ORDER BY DESC(?n) LIMIT 1001";

  const LISTED: Rows = [{ c: "http://xmlns.com/foaf/0.1/Person", n: "20000" }, { c: `${EX}x` }];

  test("are counted and listed with one query, and a later count or list asks again", async () => {
    const { ask, asked } = asking(() => ({ rows: LISTED }));
    const lists = new ClassLists();
    expect(await lists.count(ask, [GRAPH])).toEqual({ class: { count: 2 } });
    expect(await lists.list(ask, [GRAPH])).toEqual([
      { path: [GRAPH, "http://xmlns.com/foaf/0.1/Person"], name: "foaf:Person", kind: "class", rowCount: 20_000 },
      { path: [GRAPH, `${EX}x`], name: `${EX}x`, kind: "class" },
    ]);
    expect(asked).toEqual([IN_GRAPH]);
    await lists.list(ask, [GRAPH]);
    await lists.count(ask, [GRAPH]);
    await lists.count(ask, [GRAPH]);
    expect(asked.length).toBe(4);
    await lists.count(ask, ["Default graph"]);
    expect(asked.at(-1)).toBe(IN_DEFAULT);
  });

  test("of an answer older than 30 seconds are asked for again", async () => {
    const { ask, asked } = asking(() => ({ rows: classes(1) }));
    const lists = new ClassLists();
    const { now } = Date;
    try {
      await lists.count(ask, [GRAPH]);
      Date.now = () => now() + 30_001;
      await lists.list(ask, [GRAPH]);
    } finally {
      Date.now = now;
    }
    expect(asked.length).toBe(2);
  });

  test("asked for twice at once take one query, and one of their own where the first was cancelled", async () => {
    const { ask, asked } = asking(() => ({ rows: classes(2) }));
    const lists = new ClassLists();
    const both = await Promise.all([lists.count(ask, [GRAPH]), lists.count(ask, [GRAPH]), lists.list(ask, [GRAPH])]);
    expect(both[0]).toEqual(both[1]);
    expect(both[2].length).toBe(2);
    expect(asked.length).toBe(1);
    const cancelled = asking(() => refused("cancelled"));
    const [first, second] = await Promise.allSettled([lists.count(cancelled.ask, [GRAPH]), lists.count(ask, [GRAPH])]);
    expect([first.status, second.status]).toEqual(["rejected", "fulfilled"]);
    // Any other failure is the answer to both.
    const slow = asking(() => refused("timeout", "Too slow."));
    const answers = await Promise.all([lists.count(slow.ask, [GRAPH]), lists.count(ask, [GRAPH])]);
    expect(answers[0]).toEqual({ class: { unavailable: "Too slow." } });
    expect(answers[1]).toEqual(answers[0]);
  });

  test("over 1,000, or of a part, say so", async () => {
    const lists = new ClassLists();
    const { ask } = asking(() => ({ rows: classes(1_001) }));
    expect(await lists.count(ask, [GRAPH])).toEqual({
      class: { count: 1_000, sampledFrom: "the 1,000 classes with the most subjects; find the others with a query" },
    });
    expect((await lists.list(ask, [GRAPH])).length).toBe(1_000);
    const part = asking(() => ({ rows: classes(2), isPartial: true }));
    expect(await lists.count(part.ask, [GRAPH])).toEqual({
      class: { count: 2, sampledFrom: "a part of this graph, since the server did not send every class" },
    });
    expect((await lists.list(part.ask, [GRAPH]))[0]).not.toHaveProperty("rowCount");
  });

  test("that could not be read are said so by the count, and a failed count is not kept", async () => {
    const lists = new ClassLists();
    const { ask, asked } = asking(() => refused("timeout", "Too slow."));
    expect(await lists.count(ask, [GRAPH])).toEqual({ class: { unavailable: "Too slow." } });
    await expect(lists.list(ask, [GRAPH])).rejects.toThrow("Too slow.");
    expect(asked.length).toBe(2);
    await expect(lists.count(asking(() => refused("cancelled")).ask, [GRAPH])).rejects.toMatchObject({
      kind: "cancelled",
    });
  });

  test("of many graphs are not all kept", async () => {
    const { ask, asked } = asking(() => ({ rows: classes(1) }));
    const lists = new ClassLists();
    const names = Array.from({ length: 20 }, (_, at) => [`${EX}${at}`]);
    for (const name of names) {
      await lists.count(ask, name);
    }
    await lists.list(ask, names[0] as string[]);
    await lists.list(ask, names[19] as string[]);
    expect(asked.length).toBe(21);
  });
});

describe("a class", () => {
  const QUERY = (front: string, behind: string) =>
    `SELECT ?p ?t (COUNT(*) AS ?n) WHERE { { SELECT DISTINCT ?s WHERE { ${front}?s a <${EX}C>${behind} } LIMIT 100 } ${front}?s ?p ?o${behind} BIND(IF(ISIRI(?o), "IRI", IF(ISBLANK(?o), "blank node", IF(LANG(?o) != "", "text with a language", STR(DATATYPE(?o))))) AS ?t) } GROUP BY ?p ?t ORDER BY ?p LIMIT 1001`;

  test("has its properties for columns, each with the types of its values", async () => {
    const xsd = "http://www.w3.org/2001/XMLSchema#";
    const rows: Rows = [
      { p: `${EX}age`, t: `${xsd}integer` },
      { p: `${EX}age`, t: `${xsd}decimal` },
      { p: "http://www.w3.org/2000/01/rdf-schema#label", t: "text with a language" },
      { p: `${EX}where`, t: "http://www.opengis.net/ont/geosparql#wktLiteral" },
      { p: `${EX}about` },
      {},
    ];
    const { ask, asked } = asking(() => ({ rows }));
    const { columns, ...detail } = await describeClass(ask, [GRAPH, `${EX}C`]);
    expect(detail).toEqual({ path: [GRAPH, `${EX}C`], indexes: [], foreignKeys: [] });
    expect(columns.map(({ name, type }) => [name, type])).toEqual([
      [`${EX}age`, "decimal | integer"],
      ["rdfs:label", "text with a language"],
      [`${EX}where`, "geo:wktLiteral"],
      [`${EX}about`, "other"],
    ]);
    expect(columns[0]).toMatchObject({ nullable: true, isPrimary: false, provenance: "sampled" });
    await describeClass(ask, ["Default graph", `${EX}C`]);
    expect(asked).toEqual([QUERY(`GRAPH <${GRAPH}> { `, " }"), QUERY("", "")]);
  });

  test("is one of 20 at most that are described together, one after the other", async () => {
    let out = 0;
    const { ask, asked } = asking(async (text) => {
      expect((out += 1)).toBe(1);
      await Bun.sleep(1);
      out -= 1;
      return { rows: text.startsWith("SELECT ?c") ? classes(25) : [] };
    });
    const { details, truncated } = await describeClasses(ask, [GRAPH], undefined);
    expect(details.length).toBe(20);
    expect(truncated).toEqual({ limit: 20, reason: "each class is a query of its own" });
    expect(asked.length).toBe(21);
    expect((await describeClasses(ask, [GRAPH], 3)).truncated?.limit).toBe(3);
    expect(await describeClasses(asking(() => ({})).ask, [GRAPH], 30)).toEqual({ details: [] });
  });

  test("and a graph are addressed by their whole paths", async () => {
    const { ask, asked } = asking(() => ({}));
    await expect(describeClass(ask, [GRAPH])).rejects.toThrow("An object of SPARQL is a class in a graph.");
    await expect(new ClassLists().list(ask, [])).rejects.toThrow("A container of SPARQL is one graph.");
    await expect(new ClassLists().list(ask, [`${EX}a> { } #`])).rejects.toThrow("cannot be written in a query");
    expect(asked).toEqual([]);
  });
});

test("a name is shortened by a known prefix where nothing of it is lost", () => {
  expect(shownName("http://www.w3.org/2002/07/owl#Class")).toBe("owl:Class");
  expect(shownName("https://schema.org/Person")).toBe("schema:Person");
  for (const whole of [
    "http://schema.org/Person",
    "http://xmlns.com/foaf/0.1/",
    "http://xmlns.com/foaf/0.1/a/b",
    "urn:x",
    "IRI",
  ]) {
    expect(shownName(whole)).toBe(whole);
  }
});
