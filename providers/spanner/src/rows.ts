/**
 * Puts a result's values into rows. They come as one list that runs through the parts, whatever the rows: a part can
 * end within a row and within a value, whose rest is then the first value of the next one.
 */
import type { Column } from "@libredb/provider-sdk/calls";
import { uniqueFieldNames } from "@libredb/provider-sdk/rows";
import type { Dialect } from "./connection-options";
import { SpannerError } from "./errors";
import type { Part, SpannerField, WireValue } from "./part-decoder";
import { typeWords, valueOf } from "./values";

const malformed = (): SpannerError =>
  new SpannerError("connection", "Spanner's answer could not be read: a value goes on in another form.");

const isObject = (value: WireValue): value is { [name: string]: WireValue } =>
  typeof value === "object" && value !== null && !Array.isArray(value);
/** Whether a value can be cut: a text, a list or an object can, and any other comes whole. */
const isCut = (value: WireValue | undefined): boolean =>
  typeof value === "string" || (typeof value === "object" && value !== null);

/**
 * The value whose beginning is `head` and whose rest is `tail`, by the rules `PartialResultSet` states. A list or an
 * object grows in place, so each part costs what it holds and not what came before it.
 */
export function joined(head: WireValue, tail: WireValue): WireValue {
  if (typeof head === "string" && typeof tail === "string") return head + tail;
  if (Array.isArray(head) && Array.isArray(tail)) {
    const last = head.at(-1);
    const first = tail[0];
    let from = 0;
    if (last !== undefined && first !== undefined && isCut(last) && isCut(first)) {
      head[head.length - 1] = joined(last, first);
      from = 1;
    }
    for (let at = from; at < tail.length; at += 1) head.push(tail[at] as WireValue);
    return head;
  }
  if (isObject(head) && isObject(tail)) {
    for (const [name, value] of Object.entries(tail)) {
      const whole = Object.hasOwn(head, name) ? joined(head[name] as WireValue, value) : value;
      // Defined and not assigned, so a member called __proto__ is a member like any other.
      Object.defineProperty(head, name, { value: whole, writable: true, enumerable: true, configurable: true });
    }
    return head;
  }
  throw malformed();
}

export class RowAssembler {
  private held: WireValue[] = [];
  /** The last value held goes on in the next part. */
  private open = false;

  constructor(private readonly fields: readonly SpannerField[]) {}

  /** The rows that are whole with `part`, their values as they are shown. */
  take({ values, chunked }: Part): unknown[][] {
    if (values.length === 0) return [];
    let from = 0;
    if (this.open) {
      this.held.push(joined(this.held.pop() as WireValue, values[0] as WireValue));
      from = 1;
    }
    for (let at = from; at < values.length; at += 1) this.held.push(values[at] as WireValue);
    this.open = chunked;
    const width = this.fields.length;
    if (width === 0) throw malformed();
    const whole = this.held.length - (this.open ? 1 : 0);
    const end = whole - (whole % width);
    if (end === 0) return [];
    const rows: unknown[][] = [];
    for (let at = 0; at < end; at += width) {
      rows.push(this.fields.map(({ type }, column) => valueOf(type, this.held[at + column] as WireValue)));
    }
    this.held = this.held.slice(end);
    return rows;
  }

  /** Whether nothing is left that waits for its rest. */
  get isWhole(): boolean {
    return this.held.length === 0;
  }
}

/** The columns as Studio shows them: one without a name, and a name that stands twice, are told apart as the SDK does. */
export function columnsOf(fields: readonly SpannerField[], dialect: Dialect): readonly Column[] {
  const names = uniqueFieldNames(fields.map(({ name }) => name));
  return fields.map(({ type }, at) => ({ name: names[at] as string, type: typeWords(type, dialect) }));
}
