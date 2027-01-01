/**
 * The tree: each graph is a container and the classes its subjects have are its objects. A class has no schema, so its
 * columns are the properties that a sample of its subjects have.
 *
 * Each list is a query of a server's whole data, which may be large, so a count and the list behind it share one.
 */
import type {
  ColumnSchema,
  Container,
  KindCount,
  ObjectDetail,
  ObjectDetailBatch,
  TreeListAnswer,
} from "@libredb/provider-sdk/calls";
import { refusedBeforeSend, SparqlError } from "./errors";
import { addressIn, classOf, DEFAULT_GRAPH, inGraph } from "./functions";
import { shownName } from "./prefixes";

/** The most graphs, classes and rows of a description; one more is asked for, to know of others. */
const MAX_LISTED = 1_000;
const MAX_DESCRIBED = 20;
const SAMPLED_SUBJECTS = 100;
/** How long a list may take the answer of the count before it. */
const KEPT_MS = 30_000;
/** The most graphs whose classes are kept for that. */
const MAX_KEPT = 16;
const XSD = "http://www.w3.org/2001/XMLSchema#";

/** The rows of a query of the package's own, each the texts of its values by their variables. */
export interface Found {
  readonly rows: readonly Readonly<Record<string, string>>[];
  /** Whether the server left rows out. */
  readonly isPartial: boolean;
}

/** Sends a query of the package's own within a call's time. */
export type Ask = (text: string) => Promise<Found>;

const GRAPHS = `SELECT DISTINCT ?g WHERE { GRAPH ?g { ?s ?p ?o } } LIMIT ${MAX_LISTED + 1}`;

const classesIn = (graph: string): string =>
  `SELECT ?c (COUNT(*) AS ?n) WHERE { ${inGraph(graph, "?s a ?c")} FILTER(ISIRI(?c)) } GROUP BY ?c ORDER BY DESC(?n) LIMIT ${MAX_LISTED + 1}`;

/** The properties of a sample of a class's subjects, each with the types of its values. */
const propertiesOf = (graph: string, name: string): string =>
  `SELECT ?p ?t (COUNT(*) AS ?n) WHERE { { SELECT DISTINCT ?s WHERE { ${inGraph(graph, `?s a ${addressIn(name)}`)} } LIMIT ${SAMPLED_SUBJECTS} } ${inGraph(graph, "?s ?p ?o")} BIND(IF(ISIRI(?o), "IRI", IF(ISBLANK(?o), "blank node", IF(LANG(?o) != "", "text with a language", STR(DATATYPE(?o))))) AS ?t) } GROUP BY ?p ?t ORDER BY ?p LIMIT ${MAX_LISTED + 1}`;

const byCodePoint = (a: string, b: string): number => Buffer.compare(Buffer.from(a), Buffer.from(b));

/** Whether a failure is of the connection and not of one query. */
const isOfConnection = (error: unknown): boolean =>
  !(error instanceof SparqlError) || ["authentication", "connection", "cancelled"].includes(error.kind);

/** The named graphs, and what the name of the default graph says of their list. */
async function graphsOf(ask: Ask): Promise<readonly [names: readonly string[], about: string]> {
  let found: Found;
  try {
    found = await ask(GRAPHS);
  } catch (error) {
    if (isOfConnection(error)) throw error;
    // It can still be opened, and a query written, where a failed tree would leave nothing.
    return [[], " (the named graphs could not be listed)"];
  }
  // A blank node names no graph that a query could read.
  const names = [...new Set(found.rows.flatMap(({ g }) => (g === undefined || !g.includes(":") ? [] : [g])))];
  const listed = names.slice(0, MAX_LISTED).sort(byCodePoint);
  if (found.rows.length > MAX_LISTED) return [listed, " (1,000 of more named graphs are shown)"];
  return [listed, found.isPartial ? " (not every named graph is shown)" : ""];
}

export async function listGraphs(ask: Ask): Promise<readonly Container[]> {
  const [names, about] = await graphsOf(ask);
  return [
    { path: [DEFAULT_GRAPH], name: `${DEFAULT_GRAPH}${about}`, level: 0, isSessionDefault: true },
    ...names.map((name) => ({ path: [name], name, level: 0 })),
  ];
}

/** The graph a container's path holds. */
function graphOf(container: readonly string[]): string {
  const [graph, ...rest] = container;
  if (graph === undefined || rest.length > 0) throw refusedBeforeSend("A container of SPARQL is one graph.");
  return graph;
}

interface Classes {
  readonly names: readonly { readonly name: string; readonly subjects: number | undefined }[];
  readonly hasMore: boolean;
  readonly isPartial: boolean;
}

async function classesOf(ask: Ask, graph: string): Promise<Classes> {
  const { rows, isPartial } = await ask(classesIn(graph));
  const names = rows.flatMap(({ c, n }) => {
    const subjects = Number(n);
    return c === undefined ? [] : [{ name: c, subjects: Number.isSafeInteger(subjects) ? subjects : undefined }];
  });
  return { names: names.slice(0, MAX_LISTED), hasMore: rows.length > MAX_LISTED, isPartial };
}

interface Kept {
  readonly classes: Promise<Classes>;
  isOut: boolean;
  /** When its answer came. */
  since: number;
}

/** The classes of a session's graphs. */
export class ClassLists {
  private readonly kept = new Map<string, Kept>();

  /** The classes as they are now. Counts that are out together share one query. */
  private async fresh(ask: Ask, graph: string): Promise<Classes> {
    const out = this.kept.get(graph);
    if (out?.isOut === true) return this.shared(out, ask, graph);
    const kept: Kept = { classes: classesOf(ask, graph), isOut: true, since: 0 };
    this.kept.delete(graph);
    this.kept.set(graph, kept);
    for (const [each, { isOut, since }] of this.kept) {
      const isOld = !isOut && Date.now() - since > KEPT_MS;
      if (isOld || (this.kept.size > MAX_KEPT && each !== graph)) this.kept.delete(each);
    }
    try {
      const classes = await kept.classes;
      kept.since = Date.now();
      return classes;
    } catch (error) {
      if (this.kept.get(graph) === kept) this.kept.delete(graph);
      throw error;
    } finally {
      kept.isOut = false;
    }
  }

  /** The answer of a query another call sent, and one of its own where that call was cancelled. */
  private async shared(out: Kept, ask: Ask, graph: string): Promise<Classes> {
    try {
      return await out.classes;
    } catch (error) {
      if (!(error instanceof SparqlError) || error.kind !== "cancelled") throw error;
      return classesOf(ask, graph);
    }
  }

  async count(ask: Ask, container: readonly string[]): Promise<Readonly<Record<string, KindCount>>> {
    const graph = graphOf(container);
    try {
      const { names, hasMore, isPartial } = await this.fresh(ask, graph);
      const count = names.length;
      if (isPartial) {
        return { class: { count, sampledFrom: "a part of this graph, since the server did not send every class" } };
      }
      if (!hasMore) return { class: { count } };
      return {
        class: { count, sampledFrom: "the 1,000 classes with the most subjects; find the others with a query" },
      };
    } catch (error) {
      if (error instanceof SparqlError && error.kind !== "cancelled") return { class: { unavailable: error.message } };
      throw error;
    }
  }

  async list(ask: Ask, container: readonly string[]): Promise<TreeListAnswer["objects"]> {
    const graph = graphOf(container);
    const kept = this.kept.get(graph);
    const isUsable = kept !== undefined && (kept.isOut || Date.now() - kept.since <= KEPT_MS);
    // One count is taken by one list, so a refresh of the list is one of the server's data.
    if (isUsable && !kept.isOut) this.kept.delete(graph);
    const { names, isPartial } = await (isUsable ? this.shared(kept, ask, graph) : classesOf(ask, graph));
    return names.map(({ name, subjects }) => ({
      path: [graph, name],
      name: shownName(name),
      kind: "class",
      ...(isPartial || subjects === undefined ? {} : { rowCount: subjects }),
    }));
  }
}

/** A type of a value as a column names it. */
function typeName(type: string | undefined): string {
  if (type === undefined) return "other";
  return type.startsWith(XSD) ? type.slice(XSD.length) : shownName(type);
}

export async function describeClass(ask: Ask, path: readonly string[]): Promise<ObjectDetail> {
  const { graph, name } = classOf(path);
  const { rows } = await ask(propertiesOf(graph, name));
  const types = new Map<string, Set<string>>();
  for (const { p, t } of rows.slice(0, MAX_LISTED)) {
    if (p !== undefined) types.set(p, (types.get(p) ?? new Set()).add(typeName(t)));
  }
  const columns = [...types].map(([property, names]): ColumnSchema => ({
    name: shownName(property),
    type: [...names].sort(byCodePoint).join(" | "),
    nullable: true,
    isPrimary: false,
    provenance: "sampled",
  }));
  return { path: [graph, name], columns, indexes: [], foreignKeys: [] };
}

/** The classes of a graph described, each with a query of its own, so few of them. */
export async function describeClasses(
  ask: Ask,
  container: readonly string[],
  limit: number | undefined,
): Promise<ObjectDetailBatch> {
  const graph = graphOf(container);
  const { names } = await classesOf(ask, graph);
  const most = Math.min(limit ?? MAX_DESCRIBED, MAX_DESCRIBED);
  const details: ObjectDetail[] = [];
  for (const { name } of names.slice(0, most)) {
    details.push(await describeClass(ask, [graph, name]));
  }
  if (names.length <= most) return { details };
  return { details, truncated: { limit: most, reason: "each class is a query of its own" } };
}
