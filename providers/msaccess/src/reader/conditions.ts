/**
 * The conditions of a request, each held to the type of its column once and then asked for every row. A test takes the
 * value the package shows, not the one the library reads. An empty cell meets `eq` null and the `ne` of nothing.
 */
import type { Column } from "mdb-reader";
import type { Condition, Literal, Operator, ValueRule } from "../messages";
import { ReaderFailure } from "./failure";
import type { Cell } from "./values";

export type Test = (cell: Cell) => boolean;
type Compare<T> = (cell: T) => number;

const refuse = (rule: ValueRule): never => {
  throw new ReaderFailure("wrong-value", rule);
};

const RULES: Readonly<Record<Exclude<Column["type"], "complex">, ValueRule>> = {
  byte: "number",
  integer: "number",
  long: "number",
  float: "number",
  double: "number",
  bigint: "exact",
  currency: "exact",
  numeric: "exact",
  boolean: "boolean",
  datetime: "date",
  datetimextended: "date",
  repid: "guid",
  text: "text",
  memo: "text",
  binary: "binary",
  ole: "binary",
};
const ORDERED: readonly ValueRule[] = ["number", "exact", "date"];

const order = <T extends number | bigint | string>(a: T, b: T): number => (a < b ? -1 : a > b ? 1 : 0);

/** A decimal as whole units of ten to the power of minus `scale`. */
interface Decimal {
  readonly units: bigint;
  readonly scale: number;
}

const DECIMAL = /^([+-]?)(\d*)(?:\.(\d*))?$/;
const TEN = BigInt(10);
/** More digits than any type of Access holds, on both sides of the point. */
const DECIMAL_LENGTH = 64;

function decimalOf(text: string): Decimal | undefined {
  const [, sign, whole = "", part = ""] = DECIMAL.exec(text) ?? [];
  if (sign === undefined || whole + part === "" || text.length > DECIMAL_LENGTH) return undefined;
  const units = BigInt(whole + part);
  return { units: sign === "-" ? -units : units, scale: part.length };
}

function exactly(value: Literal): Compare<string | bigint> {
  const known =
    typeof value === "string" ? decimalOf(value) : Number.isSafeInteger(value) ? decimalOf(String(value)) : undefined;
  const { units, scale } = known ?? refuse("exact");
  return (cell) => {
    const own = typeof cell === "bigint" ? { units: cell, scale: 0 } : decimalOf(cell);
    if (own === undefined) throw new ReaderFailure("damaged");
    return order(own.units * TEN ** BigInt(scale), units * TEN ** BigInt(own.scale));
  };
}

const DATE = /^(\d{4}-\d\d-\d\d)(?:T(\d\d:\d\d:\d\d)(?:\.(\d{1,9}))?)?$/;

/** A date with a time of nine digits behind the second, so two of them compare as texts. */
function fullDate(text: string): string | undefined {
  const [, day, time = "00:00:00", part = ""] = DATE.exec(text) ?? [];
  if (day === undefined) return undefined;
  const moment = new Date(`${day}T${time}Z`);
  if (Number.isNaN(moment.getTime()) || !moment.toISOString().startsWith(`${day}T${time}`)) return undefined;
  return `${day}T${time}.${part.padEnd(9, "0")}`;
}

function dated(value: Literal): Compare<string> {
  const known = (typeof value === "string" ? fullDate(value) : undefined) ?? refuse("date");
  // A cell is a date the package wrote, so it needs its digits alone.
  return (cell) => order(`${cell}${cell.includes(".") ? "" : "."}`.padEnd(known.length, "0"), known);
}

const GUID = /^\{?([\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12})\}?$/;

function identified(value: Literal): Compare<string> {
  const [, known] = (typeof value === "string" ? GUID.exec(value.toLowerCase()) : null) ?? [];
  const guid = known ?? refuse("guid");
  return (cell) => order(cell, guid);
}

function numbered(value: Literal, isSingle: boolean): Compare<number> {
  if (typeof value !== "number") return refuse("number");
  if (!isSingle) return (cell) => order(cell, value);
  const single = Math.fround(value);
  return (cell) => order(Math.fround(cell), single);
}

function comparing(rule: ValueRule, value: Literal, type: Column["type"]): Compare<never> {
  switch (rule) {
    case "number":
      return numbered(value, type === "float");
    case "exact":
      return exactly(value);
    case "date":
      return dated(value);
    case "guid":
      return identified(value);
    case "boolean":
      return typeof value === "boolean" ? (cell: boolean) => (cell === value ? 0 : 1) : refuse(rule);
    case "text":
      return typeof value === "string" ? (cell: string) => (cell === value ? 0 : 1) : refuse(rule);
    default:
      return refuse(rule);
  }
}

const MEETS: Readonly<Record<Exclude<Operator, "contains">, (compared: number) => boolean>> = {
  eq: (compared) => compared === 0,
  ne: (compared) => compared !== 0,
  lt: (compared) => compared < 0,
  lte: (compared) => compared <= 0,
  gt: (compared) => compared > 0,
  gte: (compared) => compared >= 0,
};

/** The test a condition asks of a value of its column. */
export function testOf({ type }: Pick<Column, "type">, { operator, value }: Omit<Condition, "column">): Test {
  const rule = RULES[type as Exclude<Column["type"], "complex">];
  if (value === null && operator === "eq") return (cell) => cell === null;
  if (value === null && operator === "ne") return (cell) => cell !== null;
  if (operator === "contains") {
    if (rule !== "text" || typeof value !== "string") return refuse("contains");
    return (cell) => cell !== null && (cell as string).includes(value);
  }
  if (operator !== "eq" && operator !== "ne" && !ORDERED.includes(rule)) return refuse("order");
  const compare = comparing(rule, value, type);
  const meets = MEETS[operator];
  return (cell) => cell !== null && meets(compare(cell as never));
}
