/** The queries Studio writes for a class of the tree, and the package's function table. */
import { refusedBeforeSend, SparqlError } from "./errors";
import { readQuery } from "./gate";
import { UNSHOWN } from "./shown";

/** The path of the graph a query reads that names none. No address holds a blank. */
export const DEFAULT_GRAPH = "Default graph";
/** The rows a click reads, which the query states so that the user sees it. */
const CLICK_ROWS = 500;

const NOT_A_CLASS = "An object of SPARQL is a class in a graph.";
const NOT_WRITABLE = "The name of this class or its graph cannot be written in a query.";

/** What an address between `<` and `>` cannot hold. */
const NOT_IN_ADDRESS = /[\u0000-\u0020<>"{}|^`\\]/;

export interface ClassPath {
  readonly graph: string;
  readonly name: string;
}

/** The graph and the class that a path of the tree holds. */
export function classOf(path: readonly string[]): ClassPath {
  const [graph, name, ...rest] = path;
  if (graph === undefined || name === undefined || rest.length > 0) throw refusedBeforeSend(NOT_A_CLASS);
  return { graph, name };
}

/** `address` as a query writes it. */
export function addressIn(address: string): string {
  if (address === "" || NOT_IN_ADDRESS.test(address) || address.search(UNSHOWN) !== -1 || !address.isWellFormed()) {
    throw refusedBeforeSend(NOT_WRITABLE);
  }
  return `<${address}>`;
}

/** `pattern` read from `graph`. */
export const inGraph = (graph: string, pattern: string): string =>
  graph === DEFAULT_GRAPH ? pattern : `GRAPH ${addressIn(graph)} { ${pattern} }`;

/** `text` where the gate takes it from a read-only connection too, since a name in it may be one it refuses. */
function passed(text: string): string {
  try {
    return readQuery(text, true).text;
  } catch (error) {
    throw error instanceof SparqlError ? refusedBeforeSend(NOT_WRITABLE) : error;
  }
}

/** Every property of the subjects of a class. */
function subjects(path: readonly string[]): string {
  const { graph, name } = classOf(path);
  const pattern = inGraph(graph, `?subject a ${addressIn(name)} ; ?property ?value .`);
  return passed(`SELECT ?subject ?property ?value WHERE {\n  ${pattern}\n}\nLIMIT ${CLICK_ROWS}`);
}

/** The number of the subjects of a class. */
function count(path: readonly string[]): string {
  const { graph, name } = classOf(path);
  const pattern = inGraph(graph, `?subject a ${addressIn(name)}`);
  return passed(`SELECT (COUNT(DISTINCT ?subject) AS ?subjects) WHERE { ${pattern} }`);
}

const ACTIONS: Readonly<Record<string, (path: readonly string[]) => string>> = Object.freeze({
  instances: subjects,
  count,
});

/** The query of a row's action, and null for a name no query can hold. */
function sparqlRowAction(path: readonly string[], actionId: string): string | null {
  const write = Object.hasOwn(ACTIONS, actionId) ? ACTIONS[actionId] : undefined;
  if (write === undefined) throw refusedBeforeSend("A class of SPARQL has no such action.");
  classOf(path);
  try {
    return write(path);
  } catch (error) {
    if (error instanceof SparqlError) return null;
    throw error;
  }
}

/** The package's function table, by engine id and by the name the manifest states. */
export const SPARQL_FUNCTIONS = Object.freeze({
  sparql: Object.freeze({ sparqlTable: subjects, sparqlSelect: subjects, sparqlRowAction }),
});
