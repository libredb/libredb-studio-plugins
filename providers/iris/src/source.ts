/**
 * An object's source. The server keeps the query of a view and the body of a routine or a trigger, and no statement
 * that makes one: a view's is put together here, and a body is shown as a body.
 */
import {
  applySourceBound,
  type ObjectSourceDocument,
  type ObjectSourcePart,
  SOURCE_CHARACTER_LIMIT,
} from "@libredb/provider-sdk/calls";
import { asText } from "./answer";
import { type Ask, guarded, unguarded } from "./ask";
import { IrisError } from "./errors";
import { asPath } from "./names";
import { type Kind, partsOf } from "./objects";

const I = "INFORMATION_SCHEMA";
/** The lengths at which the catalog cuts each text. */
const VIEW_LIMIT = 1_048_576;
const ROUTINE_LIMIT = 8_192;
const TRIGGER_LIMIT = 4_096;

const NO_TABLE_SOURCE =
  "InterSystems IRIS keeps a table as a class with storage of its own, and its catalog holds no statement that makes it.";
const NOT_READ = "The server states no text for it, or the account may not read it.";
const OPTIONS = "/*#OPTIONS ";
const VIEW_NOTE = "-- Put together from the query the server keeps, without the comment it adds of its own.";
const BODY_NOTE =
  "-- The body alone, as the server keeps it. For a routine written in SQL it is the ObjectScript the server made of it.";

const MISSING = "The object does not exist, or the account may not see it.";

/** `text` without the comment the server adds at its end. */
function withoutOptions(text: string): string {
  const whole = text.trimEnd();
  const from = whole.lastIndexOf(OPTIONS);
  return from !== -1 && whole.indexOf("*/", from) === whole.length - 2 ? whole.slice(0, from).trimEnd() : text;
}

/** The statement that makes a view, from its `(columns)` and its query. */
export function viewStatement(path: readonly string[], definition: string): string {
  const text = withoutOptions(definition);
  const list = /^\s*\((?:"[^"]*"|[^()"])*\)/.exec(text)?.[0] ?? "";
  const query = text
    .slice(list.length)
    .trim()
    .replace(/^AS\s+/i, "");
  return `${VIEW_NOTE}\nCREATE VIEW ${asPath(path)} ${list.trim()}${list === "" ? "" : " "}AS\n${query}`;
}

async function definitionOf(ask: Ask, sql: string, parameters: readonly string[]): Promise<string> {
  const [row] = await ask(sql, parameters, 1);
  if (row === undefined) throw new IrisError("query", MISSING);
  return unguarded(asText(row[0]));
}

function part(
  text: string,
  { limit, form }: { readonly limit: number; readonly form: "complete" | "partial" },
): ObjectSourcePart {
  const bounded = applySourceBound(text, SOURCE_CHARACTER_LIMIT);
  const truncated =
    bounded.truncated ??
    (text.length >= limit
      ? { limit, reason: `The server's catalog holds no more than ${limit.toLocaleString("en-US")} characters of it.` }
      : undefined);
  return {
    id: "definition",
    label: form === "complete" ? "Definition" : "Body",
    text: bounded.text,
    language: "sql",
    form: truncated === undefined ? form : "partial",
    origin: "regenerated",
    ...(truncated === undefined ? {} : { truncated }),
  };
}

const unavailable = (reason: string): ObjectSourcePart => ({
  id: "definition",
  label: "Definition",
  unavailable: reason,
});

export async function readSource(ask: Ask, path: readonly string[], kind: Kind): Promise<ObjectSourceDocument> {
  const names = partsOf(path, kind === "trigger" ? 3 : 2);
  const answer = (only: ObjectSourcePart): ObjectSourceDocument => ({ path, kind, parts: [only] });
  if (kind === "table") return answer(unavailable(NO_TABLE_SOURCE));
  if (kind === "view") {
    const text = await definitionOf(
      ask,
      `SELECT ${guarded("VIEW_DEFINITION")} AS d FROM ${I}.VIEWS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?`,
      names,
    );
    if (text === "") return answer(unavailable(NOT_READ));
    return answer(part(viewStatement(names, text), { limit: VIEW_LIMIT, form: "complete" }));
  }
  const isTrigger = kind === "trigger";
  const text = await definitionOf(
    ask,
    isTrigger
      ? `SELECT ${guarded("ACTION_STATEMENT")} AS d FROM ${I}.TRIGGERS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND TRIGGER_NAME = ?`
      : `SELECT ${guarded("ROUTINE_DEFINITION")} AS d FROM ${I}.ROUTINES WHERE ROUTINE_SCHEMA = ? AND ROUTINE_NAME = ? AND ROUTINE_TYPE = '${kind.toUpperCase()}'`,
    names,
  );
  if (text.trim() === "") return answer(unavailable(NOT_READ));
  const limit = isTrigger ? TRIGGER_LIMIT : ROUTINE_LIMIT;
  return answer(part(`${BODY_NOTE}\n${text.replace(/^[\r\n]+/, "")}`, { limit, form: "partial" }));
}
