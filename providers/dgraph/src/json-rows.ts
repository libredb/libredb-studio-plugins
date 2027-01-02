/**
 * The elements of the blocks of an answer, found in its bytes as they come:
 * `{"data":{"<block>":[<element>,...],...},"extensions":{...}}`, or `{"errors":[...],"data":null}`.
 *
 * A block is known by its place and not by its name, since a query names its blocks as it likes. Each element is handed
 * over as its text, and read only where a page shows it (members.ts). The list of a `@groupby` stands in an element of
 * its own, and its groups are the elements then.
 */
import { jsonOf } from "./answer";
import { DgraphError, notDgraph } from "./errors";

const MIB = 1_048_576;
const MAX_ROW_MIB = 16;
const MAX_ROW_DEPTH = 250;
const ROW_TOO_LARGE = `One row is larger than ${MAX_ROW_MIB} MiB, the most this provider reads. Bound its lists with first:, or a @recurse with depth:.`;
const ROW_TOO_DEEP = `One row is nested deeper than ${MAX_ROW_DEPTH} levels, the most this provider reads. Bound a @recurse with depth:.`;

const QUOTE = 0x22;
const COMMA = 0x2c;
const COLON = 0x3a;
const LIST_OPENS = 0x5b;
const BACKSLASH = 0x5c;
const LIST_CLOSES = 0x5d;
const OBJECT_OPENS = 0x7b;
const OBJECT_CLOSES = 0x7d;
const isSpace = (byte: number): boolean => byte === 0x20 || (byte >= 0x09 && byte <= 0x0d);

/** How many brackets are open where the members of the answer, those of `data` and the elements of a block stand. */
const IN_ANSWER = 1;
const IN_DATA = 2;
const IN_BLOCK = 3;
/** Where the groups of `{"@groupby":[...]}`, an element of a block, stand. */
const IN_GROUPS = 5;
const BEFORE_GROUPS = '{"@groupby":';

export interface Element {
  readonly block: string;
  readonly text: string;
  /** Its number in the list, from 1. */
  readonly place: number;
  /** Whether the list ends behind it. */
  readonly isLast: boolean;
}

/** What is kept of the bytes, until its end. */
type Kept = "name" | "element" | "failure" | "extensions";

/** The most bytes of each. A name or a failure that is larger is none of Dgraph's. */
const MOST: Readonly<Record<Kept, number>> = {
  name: MIB,
  element: MAX_ROW_MIB * MIB,
  failure: MIB,
  extensions: MIB,
};

export class AnswerParser {
  /** The text of what Dgraph says went wrong. */
  failure: string | undefined;
  /** What it says beside the data, where that is short enough to be read. */
  extensions: string | undefined;
  /** Whether the answer has data, be it without a block. */
  hasData = false;
  /** Whether the answer came to its end. */
  isWhole = false;

  private depth = 0;
  private isInString = false;
  private isEscaped = false;
  /** The name of the member that is being read, of the answer or of its data. */
  private member = "";
  private isBehindColon = false;
  private isInData = false;
  /** How many brackets are open where elements stand, 0 outside of a block. */
  private elementsAt = 0;
  private place = 0;
  /** Whether the element of the groups is still to be closed behind them. */
  private isBehindGroups = false;

  private kept: Kept | undefined;
  private keptParts: Buffer[] = [];
  private keptBytes = 0;
  /** Where in the part that is being read the kept bytes begin. */
  private from = 0;
  private part: Buffer = Buffer.alloc(0);
  private elements: Element[] = [];

  /** The elements that ended in the part read last, also where something else in it was refused. */
  get found(): readonly Element[] {
    return this.elements;
  }

  /** The elements that ended in `part`, which follows the parts before. */
  take(part: Buffer): readonly Element[] {
    this.part = part;
    this.elements = [];
    for (let at = 0; at < part.length; at += 1) this.byte(part[at] as number, at);
    if (this.kept !== undefined) this.hold(part.length);
    this.part = Buffer.alloc(0);
    return this.elements;
  }

  private byte(byte: number, at: number): void {
    if (this.isInString) {
      if (this.isEscaped) this.isEscaped = false;
      else if (byte === BACKSLASH) this.isEscaped = true;
      else if (byte === QUOTE) this.endString(at);
      return;
    }
    switch (byte) {
      case QUOTE:
        this.beginString(at);
        break;
      case OBJECT_OPENS:
      case LIST_OPENS:
        this.open(byte, at);
        break;
      case OBJECT_CLOSES:
      case LIST_CLOSES:
        this.close(byte, at);
        break;
      case COMMA:
        this.comma(at);
        break;
      case COLON:
        if (this.isAmongMembers) this.isBehindColon = true;
        break;
      default:
        if (!isSpace(byte)) this.scalar(at);
    }
  }

  /** Whether the names of the answer's members or of its blocks stand here. */
  private get isAmongMembers(): boolean {
    return this.depth === IN_ANSWER || (this.depth === IN_DATA && this.isInData);
  }

  private beginString(at: number): void {
    this.isInString = true;
    if (!this.isAmongMembers) this.scalar(at);
    else if (!this.isBehindColon) this.keep("name", at);
    else this.scalar(at);
  }

  private endString(at: number): void {
    this.isInString = false;
    if (this.kept === "name") this.member = jsonOf(this.keptUntil(at + 1)) as string;
  }

  /** A value that is no list and no object, which neither the answer nor a block is. */
  private scalar(at: number): void {
    if (this.depth === 0 || (this.depth === IN_DATA && this.isInData)) throw notDgraph();
    this.beginElement(at);
  }

  private beginElement(at: number): void {
    if (this.elementsAt === 0 || this.depth !== this.elementsAt || this.kept !== undefined) return;
    if (this.isBehindGroups) throw notDgraph();
    this.place += 1;
    this.keep("element", at);
  }

  private open(byte: number, at: number): void {
    if (this.depth === 0 && (this.isWhole || byte !== OBJECT_OPENS)) throw notDgraph();
    if (this.depth === IN_ANSWER) this.openMember(byte, at);
    else if (this.depth === IN_DATA && this.isInData) {
      if (byte !== LIST_OPENS) throw notDgraph();
      [this.elementsAt, this.place] = [IN_BLOCK, 0];
    } else {
      if (this.isBehindGroups) throw notDgraph();
      this.beginElement(at);
      if (byte === LIST_OPENS && this.isBeforeGroups(at)) this.elementsAt = IN_GROUPS;
    }
    this.depth += 1;
    if (this.elementsAt !== 0 && this.depth - this.elementsAt > MAX_ROW_DEPTH) {
      throw new DgraphError("byte-budget-refusal", ROW_TOO_DEEP);
    }
  }

  private openMember(byte: number, at: number): void {
    if (this.member === "errors") this.keep("failure", at);
    else if (this.member === "extensions") this.keep("extensions", at);
    else if (this.member === "data" && byte === OBJECT_OPENS) {
      this.isInData = true;
      this.hasData = true;
      this.isBehindColon = false;
    }
  }

  /** Whether the list that opens at `at` holds the groups of a block. What was kept before it is let go then. */
  private isBeforeGroups(at: number): boolean {
    const isFirstOfElement = this.elementsAt === IN_BLOCK && this.depth === IN_BLOCK + 1;
    if (!isFirstOfElement || this.keptBytes + at - this.from !== BEFORE_GROUPS.length) return false;
    const before = Buffer.concat([...this.keptParts, this.part.subarray(this.from, at)]).toString("latin1");
    if (before !== BEFORE_GROUPS) return false;
    this.letGo();
    this.place = 0;
    return true;
  }

  private close(byte: number, at: number): void {
    if (this.depth === 0) throw notDgraph();
    this.depth -= 1;
    if (this.elementsAt !== 0 && this.depth === this.elementsAt - 1) {
      if (byte !== LIST_CLOSES) throw notDgraph();
      this.endElement(at, true);
      this.isBehindGroups = this.elementsAt === IN_GROUPS;
      this.elementsAt = this.isBehindGroups ? IN_BLOCK : 0;
    } else if (this.depth === IN_ANSWER) {
      if (this.kept === "failure") this.failure = this.keptUntil(at + 1);
      else if (this.kept === "extensions") this.extensions = this.keptUntil(at + 1) || undefined;
      this.isInData = false;
    } else if (this.depth === 0) this.isWhole = true;
  }

  private comma(at: number): void {
    if (this.isAmongMembers) this.isBehindColon = false;
    else if (this.elementsAt !== 0 && this.depth === this.elementsAt) this.endElement(at, false);
    else if (this.isBehindGroups) throw notDgraph();
  }

  private endElement(at: number, isLast: boolean): void {
    this.isBehindGroups = false;
    if (this.kept !== "element") return;
    this.elements.push({ block: this.member, text: this.keptUntil(at), place: this.place, isLast });
  }

  private keep(kept: Kept, at: number): void {
    this.kept = kept;
    this.from = at;
  }

  /** What was kept, up to `end` in this part. */
  private keptUntil(end: number): string {
    this.hold(end);
    const text = Buffer.concat(this.keptParts).toString("utf8");
    this.letGo();
    return text;
  }

  /** Takes the kept bytes of this part up to `end`. */
  private hold(end: number): void {
    const kept = this.kept as Kept;
    this.keptBytes += end - this.from;
    if (this.keptBytes > MOST[kept]) {
      if (kept === "element") throw new DgraphError("byte-budget-refusal", ROW_TOO_LARGE);
      if (kept !== "extensions") throw notDgraph();
      this.letGo();
      return;
    }
    this.keptParts.push(this.part.subarray(this.from, end));
    this.from = 0;
  }

  private letGo(): void {
    this.kept = undefined;
    this.keptParts = [];
    this.keptBytes = 0;
  }
}
