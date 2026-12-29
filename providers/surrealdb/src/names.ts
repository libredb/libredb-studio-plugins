/**
 * The names of namespaces, databases, tables and functions, as a request header and as SurrealQL.
 *
 * A name comes from the tree, from the connection or from the text a user typed, so none is written into a header or a
 * statement but through these functions.
 */
import { refusedBeforeSend } from "./errors";
import { shownSentence } from "./shown";

/** The most characters of a name a sentence repeats. */
const SHOWN_CHARACTERS = 100;
/** The most characters of a name of the server. */
const MAX_NAME = 1_024;
/** What a request header carries: printable ASCII with no space at an end, and as much of it as fits beside others. */
const HEADER_NAME = /^(?! )[\x20-\x7e]{1,255}(?<! )$/;

/** Where a statement runs, as the request's headers name it. */
export interface Scope {
  readonly namespace?: string | undefined;
  readonly database?: string | undefined;
}

export function shownName(name: string): string {
  return shownSentence(name.length > SHOWN_CHARACTERS ? `${name.slice(0, SHOWN_CHARACTERS)}...` : name);
}

/** `scope` where each of its names can stand in a header; `refuse` makes the failure of one that cannot. */
export function headerScope(scope: Scope, refuse: (sentence: string) => Error = refusedBeforeSend): Scope {
  for (const kind of ["namespace", "database"] as const) {
    const name = scope[kind];
    if (name !== undefined && !HEADER_NAME.test(name)) {
      throw refuse(
        `The ${kind} ${shownName(name)} cannot be named in a request: only printable ASCII can. Nothing was sent.`,
      );
    }
  }
  return scope;
}

function checked(name: string): string {
  if (name === "" || name.length > MAX_NAME || name.includes("\0")) {
    throw refusedBeforeSend(`${shownName(name)} is no name of SurrealDB. Nothing was sent.`);
  }
  return name;
}

/** A name in backticks, as SurrealQL reads it back. */
export function quotedName(name: string): string {
  return `\`${checked(name).replace(/[\\`]/g, "\\$&")}\``;
}

/** A name as a text of SurrealQL, for a member of an object. */
export function textOfName(name: string): string {
  return `'${checked(name).replace(/[\\']/g, "\\$&")}'`;
}
