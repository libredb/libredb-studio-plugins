/**
 * The editor's text as one request: a JSON object with one operation of the closed table, or a PartiQL statement. The
 * reading is pure, and both the run and the confirmation reader stand on it, so what is confirmed is what is sent.
 *
 * It refuses what a server would ignore or take otherwise than it reads: a member the operation does not have, a key
 * written twice, a limit of none, a number not written as a text. Everything else about a request is the server's to
 * judge.
 */
import { repeatsAKey } from "@libredb/provider-sdk/values";
import { refusesParse } from "./answer";
import type { JsonObject } from "./client";
import { EDITOR_OPERATIONS, type EditorOperationName, isEditorOperation, REPLACED_MEMBERS } from "./operations";
import { type PartiqlVerb, readVerb } from "./partiql";
import { shownSentence } from "./shown";

export type EditorRequest =
  | {
      readonly form: "json";
      readonly operation: EditorOperationName;
      readonly body: JsonObject;
      readonly writes: boolean;
    }
  | { readonly form: "partiql"; readonly statement: string; readonly verb: PartiqlVerb; readonly writes: boolean };

/** The longest text read, which the manifest states for the confirmation too; an item holds at most 400 KB. */
const MAX_TEXT_BYTES = 1_048_576;
/** The longest statement a server takes, as the API reference states it. */
const MAX_STATEMENT_CHARACTERS = 8_192;
const MAX_NAME_SHOWN = 64;
/** The members of a request that are numbers. */
const COUNTS: ReadonlySet<string> = new Set(["Limit", "Segment", "TotalSegments"]);

const NOT_A_REQUEST =
  'The editor takes PartiQL, or one JSON request such as {"Scan": {"TableName": "Orders", "Limit": 50}}.';

/** The body is sent as its parse is written again, which would name another item where the parse rounded a key. */
const NUMBER_NOT_TEXT =
  'A number inside a request is written as a text, such as {"N": "12"}, because a JSON number may lose digits.';

const refusal = (sentence: string) => ({ refusal: `${sentence} Nothing was sent.` });

/** A name from the text as a sentence shows it. */
const shown = (name: string): string => shownSentence(name.slice(0, MAX_NAME_SHOWN));

const isObject = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Whether `value`, whose depth the parse bounded, is or holds a JSON number. */
function holdsNumber(value: unknown): boolean {
  if (typeof value === "number") return true;
  return typeof value === "object" && value !== null && Object.values(value).some(holdsNumber);
}

function parsed(text: string): unknown {
  if (refusesParse(text) !== null) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function readJson(text: string): EditorRequest | { readonly refusal: string } {
  const request = parsed(text);
  if (!isObject(request)) return refusal(NOT_A_REQUEST);
  if (repeatsAKey(text)) return refusal("The JSON request names one member twice.");
  const [entry, ...others] = Object.entries(request);
  if (entry === undefined || others.length > 0) return refusal(NOT_A_REQUEST);
  const [operation, body] = entry;
  if (!isEditorOperation(operation)) {
    return refusal(
      `${shown(operation)} is not an operation the editor sends. It sends GetItem, Query, Scan, PutItem, UpdateItem and DeleteItem.`,
    );
  }
  if (!isObject(body)) return refusal(NOT_A_REQUEST);
  const { members, writes }: { members: readonly string[]; writes: boolean } = EDITOR_OPERATIONS[operation];
  const unknown = Object.keys(body).find((name) => !members.includes(name));
  if (unknown !== undefined) {
    const successor = Object.hasOwn(REPLACED_MEMBERS, unknown) ? REPLACED_MEMBERS[unknown] : undefined;
    return refusal(
      successor === undefined
        ? `${operation} takes no member ${shown(unknown)} here. A server ignores a member it does not know.`
        : `${operation} takes no member ${unknown} here: write ${successor} in its place.`,
    );
  }
  if (typeof body.TableName !== "string" || body.TableName === "") {
    return refusal(`${operation} needs TableName, the table's name as a text.`);
  }
  if (Object.hasOwn(body, "Limit") && !(Number.isSafeInteger(body.Limit) && (body.Limit as number) >= 1)) {
    return refusal("Limit is a whole number from 1.");
  }
  if (Object.entries(body).some(([name, value]) => !COUNTS.has(name) && holdsNumber(value))) {
    return refusal(NUMBER_NOT_TEXT);
  }
  return { form: "json", operation, body, writes };
}

export function readRequest(text: string): EditorRequest | { readonly refusal: string } {
  if (Buffer.byteLength(text, "utf8") > MAX_TEXT_BYTES) {
    return refusal("The text is longer than 1 MiB, the most the editor sends.");
  }
  const start = /[^ \t\r\n]/.exec(text)?.[0];
  if (start === undefined) return refusal(NOT_A_REQUEST);
  if (start === "{") return readJson(text);
  const reading = readVerb(text);
  if ("refusal" in reading) return reading;
  if (text.length > MAX_STATEMENT_CHARACTERS) {
    const [most, length] = [MAX_STATEMENT_CHARACTERS, text.length].map((count) => count.toLocaleString("en-US"));
    return refusal(`A PartiQL statement holds at most ${most} characters, and this one has ${length}.`);
  }
  return { form: "partiql", statement: text, verb: reading.verb, writes: reading.verb !== "SELECT" };
}

/** The word a sentence and the confirmation name a request by. */
export function nameOf(request: EditorRequest): string {
  return request.form === "json" ? request.operation : request.verb;
}
