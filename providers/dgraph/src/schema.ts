/**
 * What Dgraph says of its predicates and types: the whole of it, which fills the tree, and which of some names it
 * knows. It says only what the user of the connection may read.
 */
import { isObject, memberOf } from "./answer";
import { notDgraph } from "./errors";
import { inBrackets } from "./names";

/** Sends a query of the package's own within the time of its call, and answers its `data`. */
export type Read = (text: string) => Promise<unknown>;

const WHOLE = "schema {}";
/** What every store has, so its question reads no node and takes the sign-in, the path and a working server. */
const TRIAL = "schema(pred: dgraph.type) { type }";
/** The most names one question asks for. */
const MAX_ASKED = 200;

export interface Predicate {
  readonly name: string;
  readonly type: string;
  readonly isList: boolean;
  readonly hasLanguages: boolean;
  readonly tokenizers: readonly string[];
  readonly reverse: boolean;
  readonly count: boolean;
  readonly upsert: boolean;
  readonly unique: boolean;
}

export interface Schema {
  readonly predicates: ReadonlyMap<string, Predicate>;
  /** The fields of each type by its name. */
  readonly types: ReadonlyMap<string, readonly string[]>;
}

/** The names of the server's own. */
const isOwn = (name: string): boolean => name.startsWith("dgraph.");

/** The list `name` of `value`, which is left out where it has nothing. */
function listOf(value: unknown, name: string): readonly unknown[] {
  const list = memberOf(value, name) ?? [];
  if (!Array.isArray(list)) throw notDgraph();
  return list;
}

function textOf(value: unknown, name: string): string {
  const text = memberOf(value, name);
  if (typeof text !== "string") throw notDgraph();
  return text;
}

function predicateOf(said: unknown): Predicate {
  const is = (name: string): boolean => memberOf(said, name) === true;
  return {
    name: textOf(said, "predicate"),
    type: textOf(said, "type"),
    isList: is("list"),
    hasLanguages: is("lang"),
    tokenizers: listOf(said, "tokenizer").filter((each) => typeof each === "string"),
    reverse: is("reverse"),
    count: is("count"),
    upsert: is("upsert"),
    unique: is("unique"),
  };
}

/** The predicates and types of the store, without the server's own. */
export async function readSchema(read: Read): Promise<Schema> {
  const data = await read(WHOLE);
  const predicates = listOf(data, "schema").map(predicateOf);
  const types = listOf(data, "types").map(
    (said) =>
      [textOf(said, "name"), [...new Set(listOf(said, "fields").map((field) => textOf(field, "name")))]] as const,
  );
  return {
    predicates: new Map(predicates.filter(({ name }) => !isOwn(name)).map((each) => [each.name, each])),
    types: new Map(types.filter(([name]) => !isOwn(name))),
  };
}

/** Asks for what every store has. */
export async function askTrial(read: Read): Promise<void> {
  if (!isObject(await read(TRIAL))) throw notDgraph();
}

/** Those of `names` that Dgraph does not know for this user. A name that cannot be asked for is left out. */
export async function unknownOf(read: Read, names: readonly string[]): Promise<readonly string[]> {
  const asked = new Map(names.slice(0, MAX_ASKED).map((name) => [name, inBrackets(name)]));
  for (const [name, written] of asked) if (written === undefined) asked.delete(name);
  if (asked.size === 0) return [];
  const data = await read(`schema(pred: [${[...asked.values()].join(", ")}]) { type }`);
  const known = new Set(listOf(data, "schema").map((said) => textOf(said, "predicate")));
  return [...asked.keys()].filter((name) => !known.has(name));
}
