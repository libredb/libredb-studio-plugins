/**
 * A document of very many items as a row: the text of each field that is a document or a list, written from the bytes
 * the server sent with no more than 64 KiB of them made values at a time.
 *
 * The text is what `JSON.stringify` writes of the value a smaller document shows (`values.ts`): each scalar is still
 * read by the driver and written by `serializeMongoValue`. One thing the bytes tell that the value does not: the
 * fields of a document stand in the order they are stored in, and one stored twice stands twice, where JavaScript puts
 * the names that are integers first and keeps the last of two.
 *
 * A reference (`$ref`, `$id`) and JavaScript code with its scope are shown as a string that holds their Extended JSON
 * (`bsonScalarText`). They may hold as much as any document, so a large one of them is written in pieces too.
 */
import { PAGE_MAX_BYTES, textInPieces } from "@libredb/provider-sdk/calls";
import { compactRecord } from "@libredb/provider-sdk/values";
import type { Document } from "mongodb";
import * as mongodbDriver from "mongodb";
import {
  BOOLEAN,
  documentOf,
  eachElement,
  hasDollarName,
  holdsElements,
  LIST,
  nameOf,
  OBJECT,
  scopeOf,
  STRING,
  UNDEFINED,
} from "./bson-elements";
import type { DocumentRow } from "./rows";
import { bsonTypeOf, serializeMongoValue } from "./values";

/** How a document's bytes are read as the driver reads one of its collection. */
export type Decode = (document: Uint8Array) => Document;

/** The bytes of scalars that are read at once, and the pieces of text that wait for them. */
const RUN_BYTES = 65_536;
const RUN_PIECES = 8_192;

/**
 * What the driver makes of the document at `start` where it takes it for a reference, its other fields left out and
 * `true` in the place of a document or list in it; undefined of any other document.
 */
function referenceAt(bytes: Uint8Array, start: number, decode: Decode): Document | undefined {
  const elements: Uint8Array[] = [];
  eachElement(bytes, start, (type, at, value, next) => {
    if (!hasDollarName(bytes, at)) return;
    if (holdsElements(type)) elements.push(Buffer.of(BOOLEAN), bytes.subarray(at + 1, value), Buffer.of(1));
    else elements.push(bytes.subarray(at, next));
  });
  if (elements.length === 0) return undefined;
  const read = decode(documentOf(...elements));
  return bsonTypeOf(read) === "DBRef" ? read : undefined;
}

/** The values of the elements that `bytes` are, read by the driver, which passes over the names in a list. */
const valuesOf = (bytes: Uint8Array, decode: Decode): readonly unknown[] =>
  decode(documentOf(Buffer.of(LIST, 0), documentOf(bytes)))[""] as unknown[];

/**
 * The keys of the row `document` is, in the order the row has them, with no value made of what it holds. The driver
 * takes a whole document for a reference too, whose fields the row then has, unless `isText`: a row of texts
 * (`textRowOf`) has the names that are stored.
 */
export function keysOf(document: Uint8Array, decode: Decode, isText: boolean): string[] {
  const reference = isText ? undefined : referenceAt(document, 0, decode);
  if (reference !== undefined) return Object.keys(reference);
  const names: [name: string, value: null][] = [];
  eachElement(document, 0, (_type, at, value) => {
    names.push([nameOf(document, at, value), null]);
  });
  return Object.keys(compactRecord(names));
}

/** How the values of one text are written. */
interface Notation {
  /** What is written of a scalar. */
  scalar(value: unknown): string;
  /** Whether it is Extended JSON, where a reference is a document like any other and an undefined value is written. */
  readonly isExtended: boolean;
}

const SHOWN: Notation = {
  // An undefined value is null in a list, and as a field it is never written.
  scalar: (value) => (value === undefined ? "null" : JSON.stringify(serializeMongoValue(value))),
  isExtended: false,
};
const EXTENDED: Notation = {
  scalar: (value) => mongodbDriver.BSON.EJSON.stringify(value, { relaxed: true }),
  isExtended: true,
};

/** Writes elements of `bytes` as text to `out`, a piece at a time, until that answers that it takes no more. */
class ElementWriter {
  /** The text since the last piece, undefined in the place of each scalar of the run. */
  private pieces: (string | undefined)[] = [];
  private readonly run = new Uint8Array(RUN_BYTES);
  private runEnd = 0;
  private takesMore = true;

  constructor(
    private readonly bytes: Uint8Array,
    private readonly decode: Decode,
    private readonly notation: Notation,
    private readonly out: (piece: string) => boolean,
  ) {}

  /** The document or list that begins at `start`. */
  container(start: number, isList: boolean): void {
    this.add(isList ? "[" : "{");
    let separator = "";
    eachElement(this.bytes, start, (type, at, value, next) => {
      if (type === UNDEFINED && !isList && !this.notation.isExtended) return true;
      this.add(isList ? separator : `${separator}${JSON.stringify(nameOf(this.bytes, at, value))}:`);
      separator = ",";
      this.element(type, at, value, next);
      return this.takesMore;
    });
    this.add(isList ? "]" : "}");
  }

  /** JavaScript code whose value begins at `value`, with its scope. */
  codeWithScope(value: number): void {
    const scope = scopeOf(this.bytes, value);
    this.add('{"$code":');
    this.scalar(Buffer.concat([Buffer.of(STRING, 0), this.bytes.subarray(value + 4, scope)]));
    this.add(',"$scope":');
    this.container(scope, false);
    this.add("}");
  }

  /** Writes what is not written yet. */
  flush(): void {
    const values = this.runEnd === 0 ? [] : valuesOf(this.run.subarray(0, this.runEnd), this.decode);
    this.runEnd = 0;
    let read = 0;
    const piece = this.pieces.map((text) => text ?? this.notation.scalar(values[read++])).join("");
    this.pieces = [];
    this.takesMore = this.out(piece);
  }

  private element(type: number, at: number, value: number, next: number): void {
    if (type === LIST) return this.container(value, true);
    const isReference =
      type === OBJECT && !this.notation.isExtended && referenceAt(this.bytes, value, this.decode) !== undefined;
    if (type === OBJECT && !isReference) return this.container(value, false);
    if (!holdsElements(type) || next - at <= RUN_BYTES) return this.scalar(this.bytes, at, next);
    if (this.notation.isExtended) return this.codeWithScope(value);
    // Its Extended JSON, as the string it is here.
    this.add('"');
    this.flush();
    const inner = new ElementWriter(this.bytes, this.decode, EXTENDED, (piece) =>
      this.out(JSON.stringify(piece).slice(1, -1)),
    );
    if (isReference) inner.container(value, false);
    else inner.codeWithScope(value);
    inner.flush();
    this.add('"');
  }

  private add(text: string): void {
    if (this.pieces.length >= RUN_PIECES) this.flush();
    this.pieces.push(text);
  }

  /** The element that `source` holds from `at` to `next`, which the driver reads with the others of its run. */
  private scalar(source: Uint8Array, at = 0, next = source.byteLength): void {
    const size = next - at;
    if (size > RUN_BYTES) return this.add(this.notation.scalar(valuesOf(source.subarray(at, next), this.decode)[0]));
    if (this.runEnd + size > RUN_BYTES) this.flush();
    for (let from = at; from < next; from += 1) this.run[this.runEnd++] = source[from]!;
    this.pieces.push(undefined);
  }
}

/** A row whose fields are texts where the document holds a document or a list, and which of its keys those are. */
export interface TextRow {
  readonly row: DocumentRow;
  readonly textKeys: readonly string[];
}

/**
 * The row of a document that has more than `ROW_MAX_PARTS` items. Once its texts are longer than a page can show, which refuses the row,
 * the rest of it is left out.
 */
export function textRowOf(document: Uint8Array, decode: Decode): TextRow {
  const cells: [name: string, cell: unknown][] = [];
  const textKeys: string[] = [];
  let length = 0;
  const written = (notation: Notation, write: (writer: ElementWriter) => void): string => {
    const text = textInPieces();
    const writer = new ElementWriter(document, decode, notation, (piece) => {
      text.add(piece);
      length += piece.length;
      return length <= PAGE_MAX_BYTES;
    });
    write(writer);
    writer.flush();
    return text.toString();
  };
  eachElement(document, 0, (type, at, value, next) => {
    const name = nameOf(document, at, value);
    const isReference = type === OBJECT && referenceAt(document, value, decode) !== undefined;
    if (type === LIST || (type === OBJECT && !isReference)) {
      cells.push([name, written(SHOWN, (writer) => writer.container(value, type === LIST))]);
      textKeys.push(name);
    } else if (!holdsElements(type) || next - at <= RUN_BYTES) {
      cells.push([name, serializeMongoValue(valuesOf(document.subarray(at, next), decode)[0])]);
    } else if (isReference) {
      cells.push([name, written(EXTENDED, (writer) => writer.container(value, false))]);
    } else {
      cells.push([name, written(EXTENDED, (writer) => writer.codeWithScope(value))]);
    }
    return length <= PAGE_MAX_BYTES;
  });
  return { row: compactRecord(cells), textKeys };
}
