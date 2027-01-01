/** The lines of N-Triples that answer a CONSTRUCT and a DESCRIBE, each one triple and a row. */
import type { Tail } from "./broken-end";
import { notSparql } from "./errors";
import { checkRowSize, type RowParser } from "./rows";
import { type Cell, cellOfText, columnType, localName } from "./terms";

const LINE_FEED = 0x0a;
const XSD_STRING = "http://www.w3.org/2001/XMLSchema#string";

/** A subject or an object that is no literal, and what kind it is. */
interface Node {
  readonly value: string;
  readonly kind: string;
}
interface Triple {
  readonly cells: readonly [subject: string, predicate: string, object: Cell, type: string | null];
  readonly kinds: readonly [subject: string, predicate: string, object: string, type: string | undefined];
}

/** Between the terms stand blanks or tabs. */
const SUBJECT_AND_PREDICATE = /^(<[^<>]*>|_:[^ \t<]+)[ \t]*(<[^<>]*>)[ \t]*/;
const BEHIND_TEXT = /^(?:\^\^(<[^<>]*>)|@([A-Za-z]+(?:-[A-Za-z0-9]+)*(?:--[A-Za-z]+)?))?$/;
const SIGNS: Readonly<Record<string, string>> = {
  ...{ t: "\t", b: "\b", n: "\n", r: "\r", f: "\f" },
  ...{ '"': '"', "'": "'", "\\": "\\" },
};
const CODE = /^[0-9A-Fa-f]+$/;
const BACKSLASH = 0x5c;
/** The code units put together at once. A text of nothing but escapes takes little more than its own size this way. */
const UNITS = 8_192;

/** `text` with its escapes undone, undefined where one is none. */
function plain(text: string): string | undefined {
  if (!text.includes("\\")) return text;
  const pieces: string[] = [];
  const units = new Uint16Array(UNITS + 2);
  let filled = 0;
  for (let at = 0; at < text.length; at += 1) {
    let code = text.charCodeAt(at);
    if (code === BACKSLASH) {
      const sign = text[at + 1] ?? "";
      const digits = sign === "u" ? 4 : sign === "U" ? 8 : 0;
      const written = text.slice(at + 2, at + 2 + digits);
      const isCode = written.length === digits && CODE.test(written);
      code = isCode ? Number.parseInt(written, 16) : (SIGNS[sign]?.charCodeAt(0) ?? Number.NaN);
      if (!(code <= 0x10_ff_ff)) return undefined;
      at += 1 + digits;
    }
    if (code > 0xff_ff) {
      units[filled] = 0xd7_c0 + (code >> 10);
      units[filled + 1] = 0xdc_00 + (code & 0x3_ff);
      filled += 2;
    } else {
      units[filled] = code;
      filled += 1;
    }
    if (filled < UNITS) continue;
    pieces.push(String.fromCharCode(...units.subarray(0, filled)));
    filled = 0;
  }
  return pieces.join("") + String.fromCharCode(...units.subarray(0, filled));
}

/** Whether `text` holds a quote that no backslash stands before. */
function hasBareQuote(text: string): boolean {
  for (let at = text.indexOf('"'); at !== -1; at = text.indexOf('"', at + 1)) {
    let first = at;
    while (text.charCodeAt(first - 1) === BACKSLASH) first -= 1;
    if ((at - first) % 2 === 0) return true;
  }
  return false;
}

const BLANK_NODE = /^_:[^ \t<>"]+$/;

function nodeOf(written: string): Node | undefined {
  if (BLANK_NODE.test(written)) return { value: written, kind: "blank node" };
  const value = /^<[^<>]*>$/.test(written) ? plain(written.slice(1, -1)) : undefined;
  return value === undefined ? undefined : { value, kind: "IRI" };
}

interface Literal {
  readonly cell: Cell;
  readonly type: string | null;
  readonly kind: string;
}

function literalOf(written: string): Literal | undefined {
  // An address and a language hold no quote, so the last one ends the text.
  const end = written.lastIndexOf('"');
  const held = written.slice(1, end);
  const behind = BEHIND_TEXT.exec(written.slice(end + 1));
  if (end < 1 || behind === null || hasBareQuote(held)) return undefined;
  const text = plain(held);
  const datatype = behind[1] === undefined ? undefined : plain(behind[1].slice(1, -1));
  if (text === undefined || (behind[1] !== undefined && datatype === undefined)) return undefined;
  if (behind[2] !== undefined) return { cell: text, type: `@${behind[2]}`, kind: "string" };
  if (datatype === undefined || datatype === XSD_STRING) return { cell: text, type: null, kind: "string" };
  return { cell: cellOfText(text, datatype), type: datatype, kind: localName(datatype) };
}

/** The triple of a line, undefined for a line that is none. */
function tripleOf(line: string): Triple | undefined {
  const text = line.trim();
  const [front, subjectText = "", predicateText = ""] = SUBJECT_AND_PREDICATE.exec(text) ?? [];
  if (front === undefined || !text.endsWith(".")) return undefined;
  const subject = nodeOf(subjectText);
  const predicate = nodeOf(predicateText);
  const written = text.slice(front.length, -1).trimEnd();
  if (subject === undefined || predicate === undefined) return undefined;
  const triple = (object: Cell, kind: string, type: string | null): Triple => ({
    cells: [subject.value, predicate.value, object, type],
    kinds: [subject.kind, predicate.kind, kind, type === null ? undefined : "string"],
  });
  if (written.startsWith("<<(")) return written.endsWith(")>>") ? triple(written, "triple", null) : undefined;
  if (written.startsWith('"')) {
    const literal = literalOf(written);
    return literal === undefined ? undefined : triple(literal.cell, literal.kind, literal.type);
  }
  const node = nodeOf(written);
  return node === undefined ? undefined : triple(node.value, node.kind, null);
}

/**
 * Whether a line holds no triple and is right all the same. Two hashes begin the words a server ends an answer with
 * that it could not finish.
 */
const isPassedOver = (line: string): boolean => /^\s*(?:$|#(?!#)|VERSION\s)/.test(line);

class TriplesParser implements RowParser<Triple> {
  readonly ready = true;
  broken = false;
  /** The pieces of the line that has not ended, and their length. */
  private pieces: Buffer[] = [];
  private unfinished = 0;
  private count = 0;

  take(part: Buffer): readonly Triple[] {
    const triples: Triple[] = [];
    let from = 0;
    for (let at = part.indexOf(LINE_FEED); at !== -1 && !this.broken; at = part.indexOf(LINE_FEED, from)) {
      this.pieces.push(part.subarray(from, at));
      from = at + 1;
      this.endLine(triples);
    }
    // In memory of its own, since a small piece would hold all of the part it came in.
    const rest = Buffer.from(part.subarray(from));
    if (rest.length > 0) this.pieces.push(rest);
    this.unfinished += rest.length;
    checkRowSize(this.unfinished);
    return triples;
  }

  end(): readonly Triple[] {
    const triples: Triple[] = [];
    if (!this.broken) this.endLine(triples);
    return triples;
  }

  private endLine(triples: Triple[]): void {
    const line = Buffer.concat(this.pieces).toString("utf8");
    this.pieces = [];
    this.unfinished = 0;
    if (isPassedOver(line)) return;
    const triple = tripleOf(line);
    if (triple === undefined) this.broken = true;
    else {
      triples.push(triple);
      this.count += 1;
    }
  }

  columns(first: readonly Triple[]) {
    return ["subject", "predicate", "object", "type"].map((name, at) => ({
      name,
      type: columnType(first.map(({ kinds }) => kinds[at])),
    }));
  }

  cells({ cells }: Triple): readonly Cell[] {
    return cells;
  }

  wordsIn(tail: Tail): string | undefined {
    const text = tail.text();
    if (this.count === 0 && /^\s*(?:\{|<(?:[!?]|html))/i.test(text)) throw notSparql();
    const lines = text.split("\n");
    // The first line may be the end of one.
    const from = lines.findIndex(
      (line, at) => (at > 0 || tail.isWhole) && !isPassedOver(line) && tripleOf(line) === undefined,
    );
    const said = lines.slice(from).join("\n").trim();
    // A triple that is cut off says nothing of why.
    return from === -1 || (from === lines.length - 1 && /^(?:<|_:)/.test(said)) ? undefined : said;
  }
}

/** The parser of the answer to a CONSTRUCT or a DESCRIBE. */
export const triplesParser = (): RowParser<Triple> => new TriplesParser();
