/**
 * An answer's text as it arrives. The rows stand in a list inside of three others, and the reader of the SDK finds a
 * list in an object only, so the outer frame is taken off here: what it begins with, and what it ends with, for which
 * the last bytes that came are held back.
 *
 * An answer that begins another way has no rows. It is short, and is kept whole.
 */
import { jsonListReader } from "@libredb/provider-sdk/net";
import { memberOf, parsed, parsedRows } from "./answer";

const OPENING = Buffer.from('{"output":[{"records":', "latin1");
/** The end of the frame, which names the time the statement took, fits in this many bytes. */
const HELD = 64;
const CLOSING = /\}\],"execution_time_ms":\d{1,20}\}\s*$/;

export type FrameEnd =
  /** An answer without rows, or one of no known form. */
  | { readonly text: string }
  /** The number of rows the server states, or undefined where the answer broke off. */
  | { readonly total: number | undefined };

export class Frame {
  private readonly deepPlaces = new Set<number>();
  private readonly reader = jsonListReader("rows", (rows) => parsedRows(rows, this.deepPlaces));
  /** What came and was not read yet: the start until it can be told, and then the last bytes. */
  private held: Buffer = Buffer.alloc(0);
  private readonly other: Buffer[] = [];
  private otherBytes = 0;
  private kind: "unread" | "rows" | "other" = "unread";

  /** The object the rows stand in, with an empty list there, once the list began. */
  get head(): string | undefined {
    return this.reader.head() ?? undefined;
  }

  /** The bytes held of a row that has not ended, and those of what stands beside the rows. */
  get unfinished(): number {
    return this.reader.unfinished;
  }
  get rest(): number {
    return this.reader.rest + this.otherBytes;
  }

  get textPlaces(): ReadonlySet<number> {
    return this.reader.textPlaces.union(this.deepPlaces);
  }

  /** Takes the bytes that follow, and answers the rows that ended in them. */
  take(part: Buffer): unknown[] {
    if (this.kind === "other") return this.keep(part);
    const bytes = this.held.length === 0 ? part : Buffer.concat([this.held, part]);
    if (this.kind === "rows") return this.read(bytes);
    const known = Math.min(bytes.length, OPENING.length);
    if (bytes.compare(OPENING, 0, known, 0, known) !== 0) {
      this.kind = "other";
      this.held = Buffer.alloc(0);
      return this.keep(bytes);
    }
    if (known < OPENING.length) {
      this.held = bytes;
      return [];
    }
    this.kind = "rows";
    return this.read(bytes.subarray(OPENING.length));
  }

  /** What the text says once it ended, and the last rows of it. */
  end(): { readonly rows: unknown[]; readonly end: FrameEnd } {
    if (this.kind !== "rows")
      return { rows: [], end: { text: Buffer.concat([...this.other, this.held]).toString("utf8") } };
    const tail = this.held.toString("latin1");
    const closing = CLOSING.exec(tail);
    if (closing === null) return { rows: [], end: { total: undefined } };
    const rows = this.reader.take(this.held.subarray(0, closing.index));
    const records = this.reader.end();
    const total = records === null ? undefined : memberOf(parsed(records), "total_rows");
    return { rows, end: { total: typeof total === "number" ? total : undefined } };
  }

  private keep(part: Buffer): unknown[] {
    this.other.push(part);
    this.otherBytes += part.length;
    return [];
  }

  private read(bytes: Buffer): unknown[] {
    const read = Math.max(0, bytes.length - HELD);
    // A copy, so that the part it came in can go.
    this.held = Buffer.from(bytes.subarray(read));
    return read === 0 ? [] : this.reader.take(bytes.subarray(0, read));
  }
}
