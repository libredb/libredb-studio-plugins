/**
 * The editor's text: one JSON object that reads a table, or counts its rows, with conditions joined by "and". Which rows
 * of a read are shown is Studio's page, so there is no member for one, and none for an order.
 *
 * Whatever this module does not take is refused before the file is opened. A refusal says what is taken, and never
 * repeats what was typed. Whether a column is there, and what its conditions take, is for the reader to say.
 */
import { parseChangesNumber, repeatsAKey } from "@libredb/provider-sdk/values";
import { refusedBeforeSend } from "./errors";
import { REQUEST_BYTES } from "./limits";
import type { Condition, Literal, Operator } from "./messages";

export type AccessRequest =
  | {
      readonly kind: "read";
      readonly table: string;
      readonly columns: readonly string[] | null;
      readonly where: readonly Condition[];
    }
  | { readonly kind: "count"; readonly table: string; readonly where: readonly Condition[] };

const MAX_COLUMNS = 255;
const MAX_CONDITIONS = 20;
const MAX_TESTS = 4;
const OPERATORS: readonly Operator[] = ["eq", "ne", "lt", "lte", "gt", "gte", "contains"];
const TAKES_NULL: readonly Operator[] = ["eq", "ne"];

const TOO_LONG = `A request is at most ${REQUEST_BYTES / 1024} KiB.`;
const NOT_AN_OBJECT =
  'A request is one JSON object, such as {"read": "Orders", "where": {"City": "Ankara"}} or {"count": "Orders"}.';
const REPEATED = "A member of this request is written twice. Write it once.";
const LOSSY = "Write this number between quotes, so no digit is lost.";
const ONE_OF_TWO = 'A request has either "read" or "count", with the name of a table.';
const READ_TAKES = '"read" takes columns and where beside the table, and nothing else.';
const COUNT_TAKES = '"count" takes where beside the table, and nothing else.';
const COLUMNS = `"columns" is a list of 1 to ${MAX_COLUMNS} different column names.`;
const WHERE = `"where" is an object of 1 to ${MAX_CONDITIONS} columns, each with a value or with an object such as {"gte": 5, "lt": 10}.`;
const TESTS = `A condition has 1 to ${MAX_TESTS} of eq, ne, lt, lte, gt, gte and contains.`;
const VALUES = "A condition is compared with a text, a number, true, false or null.";
const NULLS = "null is for eq and ne: an empty cell is neither less nor more than anything.";

type Members = Readonly<Record<string, unknown>>;

const isObject = (value: unknown): value is Members =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const isLiteral = (value: unknown): value is Literal =>
  value === null || typeof value === "string" || typeof value === "number" || typeof value === "boolean";

function parsed(text: string): Members {
  if (Buffer.byteLength(text) > REQUEST_BYTES) throw refusedBeforeSend(TOO_LONG);
  let request: unknown;
  try {
    request = JSON.parse(text);
  } catch {
    throw refusedBeforeSend(NOT_AN_OBJECT);
  }
  if (!isObject(request)) throw refusedBeforeSend(NOT_AN_OBJECT);
  if (repeatsAKey(text)) throw refusedBeforeSend(REPEATED);
  if (parseChangesNumber(text)) throw refusedBeforeSend(LOSSY);
  return request;
}

function columnsOf(value: unknown): readonly string[] | null {
  if (value === undefined) return null;
  const isList = Array.isArray(value) && value.length > 0 && value.length <= MAX_COLUMNS;
  if (!isList || !value.every((name) => typeof name === "string") || new Set(value).size !== value.length) {
    throw refusedBeforeSend(COLUMNS);
  }
  return value as readonly string[];
}

function conditionsOn(column: string, stated: unknown): readonly Condition[] {
  const tests = isObject(stated) ? Object.entries(stated) : [["eq", stated] as const];
  if (tests.length === 0 || tests.length > MAX_TESTS) throw refusedBeforeSend(TESTS);
  return tests.map(([name, value]) => {
    const operator = OPERATORS.find((each) => each === name);
    if (operator === undefined) throw refusedBeforeSend(TESTS);
    if (!isLiteral(value)) throw refusedBeforeSend(VALUES);
    if (value === null && !TAKES_NULL.includes(operator)) throw refusedBeforeSend(NULLS);
    return { column, operator, value };
  });
}

function whereOf(value: unknown): readonly Condition[] {
  if (value === undefined) return [];
  const columns = isObject(value) ? Object.entries(value) : [];
  if (columns.length === 0 || columns.length > MAX_CONDITIONS) throw refusedBeforeSend(WHERE);
  return columns.flatMap(([column, stated]) => conditionsOn(column, stated));
}

export function readRequest(text: string): AccessRequest {
  const request = parsed(text);
  const { read, count, columns, where, ...others } = request;
  const table = read ?? count;
  if ((read === undefined) === (count === undefined) || typeof table !== "string") throw refusedBeforeSend(ONE_OF_TWO);
  const isRead = read !== undefined;
  if (Object.keys(others).length > 0 || (!isRead && columns !== undefined)) {
    throw refusedBeforeSend(isRead ? READ_TAKES : COUNT_TAKES);
  }
  return isRead
    ? { kind: "read", table, columns: columnsOf(columns), where: whereOf(where) }
    : { kind: "count", table, where: whereOf(where) };
}
