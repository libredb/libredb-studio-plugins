/**
 * Reads one `PartialResultSet` from its bytes into plain JavaScript values. A result is mostly values, so they are
 * built at once and not by way of the loader's own objects, and each is counted as it is built, a list ahead of what is
 * in it: a value of two bytes on the wire can take fifty in memory. A text is never larger than its part.
 *
 * The count belongs to a result and not to a part, since grpc-js reads several parts ahead of their reader. A result
 * that passes a bound throws, and the budget keeps the failure, because grpc-js replaces what its deserializer throws
 * with a status of its own.
 *
 * What stands in memory at once is a part and the row it goes on with. That is bounded too (weight.ts).
 */
import { compactRecord } from "@libredb/provider-sdk/values";
import { Reader } from "protobufjs/minimal.js";
import type { SpannerError } from "./errors";
import { characterBytes, fieldBytes, LIST_BYTES, MAX_AT_ONCE, TOO_MUCH_AT_ONCE, tooLarge } from "./weight";

/** A value as `google.protobuf.Value` holds one. */
export type WireValue = null | number | string | boolean | WireValue[] | { [name: string]: WireValue };

/** A type of a column or of a value inside one; `code` and `annotation` by the names the API gives them. */
export interface SpannerType {
  readonly code: string;
  readonly annotation?: string;
  /** The type of an array's elements. */
  readonly element?: SpannerType;
  /** The fields of a struct. */
  readonly fields?: readonly SpannerField[];
  /** The name of a protocol buffer's message or enum. */
  readonly protoName?: string;
}

export interface SpannerField {
  /** Empty for a column without a name. */
  readonly name: string;
  readonly type: SpannerType;
}

export interface Part {
  /** The result's columns, which the first part states. */
  readonly fields?: readonly SpannerField[];
  readonly values: WireValue[];
  /** The last value goes on in the next part. */
  readonly chunked: boolean;
  /** How many rows a write changed, which its last part states. */
  readonly changedRows?: number;
  /** What its values take in memory. */
  readonly weight: number;
}

export const MAX_CELLS = 3_000_000;
const MAX_TEXT_BYTES = 268_435_456;
export const MAX_COLUMNS = 10_000;
const MAX_DEPTH = 64;

const TYPE_CODES = new Map([
  [1, "BOOL"],
  [2, "INT64"],
  [3, "FLOAT64"],
  [15, "FLOAT32"],
  [4, "TIMESTAMP"],
  [5, "DATE"],
  [6, "STRING"],
  [7, "BYTES"],
  [8, "ARRAY"],
  [9, "STRUCT"],
  [10, "NUMERIC"],
  [11, "JSON"],
  [13, "PROTO"],
  [14, "ENUM"],
  [16, "INTERVAL"],
  [17, "UUID"],
]);
const ANNOTATIONS = new Map([
  [2, "PG_NUMERIC"],
  [3, "PG_JSONB"],
  [4, "PG_OID"],
]);

/** What is left for one result to become. */
export class ResultBudget {
  private cells = 0;
  private bytes = 0;
  /** What of it stands in the part that is read. */
  private part = 0;
  /** The bound that was passed. */
  failure: SpannerError | undefined;

  constructor(
    private readonly maxCells = MAX_CELLS,
    private readonly maxBytes = MAX_TEXT_BYTES,
    private readonly refusal?: SpannerError,
  ) {}

  /** The bytes counted so far. */
  get taken(): number {
    return this.bytes;
  }

  /** What was counted since the part before, a part's own weight. */
  endPart(): number {
    const { part } = this;
    this.part = 0;
    return part;
  }

  /** Counts what a value takes in memory beside its cells and its text. */
  takeRoom(bytes: number): void {
    this.part += bytes;
    if (this.part > MAX_AT_ONCE) this.fail(TOO_MUCH_AT_ONCE);
  }

  /** Counts one value, a type or a name among them, and `characters` of text it holds. */
  take(characters = 0): void {
    this.cells += 1;
    const bytes = characterBytes(characters);
    this.bytes += bytes;
    if (this.cells > this.maxCells) this.fail(`more than ${this.maxCells.toLocaleString("en-US")} values`);
    if (this.bytes > this.maxBytes) this.fail(`more than ${Math.round(this.maxBytes / 1_048_576)} MiB of values`);
    this.takeRoom(bytes);
  }

  fail(what: string): never {
    this.failure ??= this.refusal ?? tooLarge(what);
    throw this.failure;
  }
}

/** One message's fields, read in order: `read` takes the field it knows and says so, and any other is passed over. */
function eachField(reader: Reader, end: number, read: (tag: number) => boolean): void {
  if (end > reader.len) throw new RangeError("a field is longer than its message");
  while (reader.pos < end) {
    const tag = reader.uint32();
    if (!read(tag)) reader.skipType(tag & 7);
  }
  if (reader.pos !== end) throw new RangeError("a field is longer than its message");
}

/** The tag of a field whose value has a length before it: a text, or a message inside this one. */
const LENGTH = 2;
const tag = (field: number, wire: number): number => (field << 3) | wire;

class PartReader {
  private readonly reader: Reader;

  constructor(
    private readonly bytes: Buffer,
    private readonly budget: ResultBudget,
  ) {
    this.reader = Reader.create(bytes);
  }

  part(): Part {
    const values: WireValue[] = [];
    let fields: readonly SpannerField[] | undefined;
    let chunked = false;
    let changedRows: number | undefined;
    const { reader } = this;
    eachField(reader, this.bytes.length, (at) => {
      switch (at) {
        case tag(1, LENGTH):
          fields = this.rowType();
          return true;
        case tag(2, LENGTH):
          values.push(this.value(this.end(), 1));
          return true;
        case tag(3, 0):
          chunked = reader.bool();
          return true;
        case tag(5, LENGTH):
          eachField(reader, this.end(), (inner) => {
            if (inner !== tag(3, 0)) return false;
            changedRows = Number(String(reader.int64()));
            return true;
          });
          return true;
        default:
          return false;
      }
    });
    return {
      values,
      chunked,
      weight: this.budget.endPart(),
      ...(fields === undefined ? {} : { fields }),
      ...(changedRows === undefined ? {} : { changedRows }),
    };
  }

  /** Where the message or text that begins with its length here ends. */
  private end(): number {
    const length = this.reader.uint32();
    return this.reader.pos + length;
  }

  private text(): string {
    const { reader, bytes } = this;
    const end = this.end();
    if (end > reader.len) throw new RangeError("a text is longer than its message");
    const text = bytes.toString("utf8", reader.pos, end);
    this.budget.take(text.length);
    reader.pos = end;
    return text;
  }

  private value(end: number, depth: number): WireValue {
    if (depth > MAX_DEPTH) this.budget.fail(`values more than ${MAX_DEPTH} levels deep`);
    this.budget.take();
    const { reader } = this;
    let value: WireValue = null;
    eachField(reader, end, (at) => {
      switch (at) {
        case tag(1, 0):
          reader.uint32();
          value = null;
          return true;
        case tag(2, 1):
          value = reader.double();
          return true;
        case tag(3, LENGTH):
          value = this.text();
          return true;
        case tag(4, 0):
          value = reader.bool();
          return true;
        case tag(5, LENGTH):
          this.budget.takeRoom(LIST_BYTES);
          value = this.members(depth);
          return true;
        case tag(6, LENGTH): {
          this.budget.takeRoom(LIST_BYTES);
          const list: WireValue[] = [];
          eachField(reader, this.end(), (inner) => {
            if (inner !== tag(1, LENGTH)) return false;
            list.push(this.value(this.end(), depth + 1));
            return true;
          });
          // A list that grew by one keeps room for 17: a short one is held at its own length.
          value = list.length < 17 ? list.slice() : list;
          return true;
        }
        default:
          return false;
      }
    });
    return value;
  }

  private members(depth: number): WireValue {
    const members: [string, WireValue][] = [];
    const { reader } = this;
    eachField(reader, this.end(), (at) => {
      if (at !== tag(1, LENGTH)) return false;
      let name = "";
      let value: WireValue = null;
      eachField(reader, this.end(), (inner) => {
        if (inner === tag(1, LENGTH)) name = this.text();
        else if (inner === tag(2, LENGTH)) value = this.value(this.end(), depth + 1);
        else return false;
        return true;
      });
      members.push([name, value]);
      return true;
    });
    this.budget.takeRoom(fieldBytes(members.map(([name]) => name)));
    // Made from pairs, so a member called __proto__ is a member like any other.
    return compactRecord(members);
  }

  /** The columns, from the metadata's row type. */
  private rowType(): readonly SpannerField[] {
    let fields: readonly SpannerField[] = [];
    eachField(this.reader, this.end(), (at) => {
      if (at !== tag(1, LENGTH)) return false;
      fields = this.structFields(1);
      return true;
    });
    return fields;
  }

  private structFields(depth: number): readonly SpannerField[] {
    const fields: SpannerField[] = [];
    const { reader } = this;
    eachField(reader, this.end(), (at) => {
      if (at !== tag(1, LENGTH)) return false;
      if (fields.length === MAX_COLUMNS) this.budget.fail(`more than ${MAX_COLUMNS.toLocaleString("en-US")} columns`);
      let name = "";
      let type: SpannerType = { code: "TYPE_CODE_UNSPECIFIED" };
      eachField(reader, this.end(), (inner) => {
        if (inner === tag(1, LENGTH)) name = this.text();
        else if (inner === tag(2, LENGTH)) type = this.type(depth + 1);
        else return false;
        return true;
      });
      this.budget.take();
      fields.push({ name, type });
      return true;
    });
    return fields;
  }

  private type(depth: number): SpannerType {
    if (depth > MAX_DEPTH) this.budget.fail(`types more than ${MAX_DEPTH} levels deep`);
    this.budget.take();
    const type: { -readonly [Member in keyof SpannerType]: SpannerType[Member] } = { code: "TYPE_CODE_UNSPECIFIED" };
    const { reader } = this;
    eachField(reader, this.end(), (at) => {
      if (at === tag(1, 0)) {
        const code = reader.int32();
        type.code = TYPE_CODES.get(code) ?? `TYPE_${code}`;
      } else if (at === tag(2, LENGTH)) type.element = this.type(depth + 1);
      else if (at === tag(3, LENGTH)) type.fields = this.structFields(depth + 1);
      else if (at === tag(4, 0)) {
        const annotation = ANNOTATIONS.get(reader.int32());
        if (annotation !== undefined) type.annotation = annotation;
      } else if (at === tag(5, LENGTH)) type.protoName = this.text();
      else return false;
      return true;
    });
    return type;
  }
}

/** The part `bytes` holds, whose values are taken from `budget` before they are built. */
export function readPart(bytes: Buffer, budget: ResultBudget): Part {
  return new PartReader(bytes, budget).part();
}
