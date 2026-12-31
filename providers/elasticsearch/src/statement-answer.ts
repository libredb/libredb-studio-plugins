/**
 * The rows of one SQL statement, read from the cluster as Studio asks for them: a page's body a part at a time, and the
 * page after it only once it was read, so a large result never stands in memory whole.
 *
 * How a page looks is the transport's knowledge (`StatementPages`), since the two products spell it differently.
 */
import { BATCH_MAX_BYTES, PAGE_MAX_BYTES } from "@libredb/provider-sdk/calls";
import { type AnswerParts, type JsonListReader, jsonListReader, type Turn } from "@libredb/provider-sdk/net";
import { type SearchAnswer, type SearchColumns, SearchTransportError } from "./transport";

const MIB = 1_048_576;

/** The most one page may hold beside its rows: its columns, its cursor, or a refusal in their place. */
const PAGE_ENVELOPE_MAX_MIB = 16;

const ROW_TOO_LARGE = `One row of the result is larger than ${PAGE_MAX_BYTES / MIB} MiB and cannot be read here. Select fewer columns.`;
const ENVELOPE_TOO_LARGE = `The cluster sent more than ${PAGE_ENVELOPE_MAX_MIB} MiB beside the rows of one page, so it was not read. Select fewer columns.`;
const CLOSED = "The result was closed, so no more of it is read";

/** How long the rest of a page nobody asks for any more may take to come. */
const PASSED_PAGE_MS = 5_000;

/** What a page says beside its rows. */
export interface PageFacts extends SearchColumns {
  /** The cursor of the page after it, null where it is the last. */
  readonly cursor: string | null;
}

/** The pages of one statement on the wire of the product that answers it. */
export interface StatementPages {
  /** The member that holds a page's rows. */
  readonly rowsKey: string;
  /** How the text of rows is parsed. It throws a SyntaxError for one that is no JSON. */
  readonly parse: (text: string) => unknown;
  /** Answers once there is a place for the statement, which it keeps for all its pages. Rejects where it is stopped. */
  place(closed: AbortSignal): Promise<Turn>;
  /**
   * Asks for the first page, or for the one `cursor` names, and throws where the cluster refused it. Its request and its
   * body end with `closed`.
   */
  open(cursor: string | null, closed: AbortSignal): Promise<AnswerParts>;
  /** What a page's text without its rows says. It throws the refusal it holds, and `unreadable` where it is no page. */
  factsOf(text: string): PageFacts;
  /** The failure of a page that is not one. */
  unreadable(): SearchTransportError;
  /** `row` as its cells under `fieldNames`. It throws where it has another number of them. */
  cellsOf(fieldNames: readonly string[], row: unknown): readonly unknown[];
  /** The refusal of a statement that has a page after `pages` of them, where that is as many as are followed. */
  endless(pages: number): SearchTransportError | null;
  /** Releases what the cluster holds for the pages after the one `cursor` came with. It never throws. */
  release(cursor: string): Promise<void>;
}

/** The page being read. */
interface OpenPage {
  readonly body: AnswerParts;
  readonly reader: JsonListReader;
  bytes: number;
  /** The bytes of it that were counted as rows already. */
  counted: number;
}

export class StatementAnswer implements SearchAnswer {
  fieldNames: string[] | null = null;
  columnTypes: Record<string, string> | null = null;
  ended = false;
  rowCount = 0;
  rowBytes = 0;
  nextRowBytes: number | undefined;
  readonly textPlaces = new Set<number>();

  private turn: Turn | undefined;
  private page: OpenPage | undefined;
  private visited = 0;
  /** The cursor the last page read to its end came with. It releases the pages after it, one under way included. */
  private cursor: string | null = null;
  /** Whether the first page named its columns, or the lack of them, ahead of its rows. */
  private described = false;
  /** Whether rows were dropped for want of columns. */
  private dropped = false;
  private announced = false;
  /** Why nothing more is read. */
  private over: { readonly reason: unknown } | undefined;
  private readonly closed = new AbortController();

  constructor(private readonly pages: StatementPages) {}

  async read(): Promise<readonly (readonly unknown[])[]> {
    if (this.over !== undefined) throw this.over.reason;
    this.nextRowBytes = undefined;
    if (this.ended) return [];
    try {
      this.page ??= await this.opened();
      const part = await this.page.body.read();
      if (part !== null) return this.take(this.page, part);
      this.finish(this.page);
      return [];
    } catch (error) {
      const reason = await this.letGo(error, false);
      // Its turn may have come in the moment it was let go of.
      this.turn?.leave();
      throw reason;
    }
  }

  async close(): Promise<void> {
    await this.letGo(new SearchTransportError("cancelled", CLOSED), true);
  }

  /**
   * Lets go of the page and of what the cluster holds, once. Answers the first `reason`, which every read fails with.
   * `passes` says that the page is read to its end for its cursor.
   */
  private async letGo(reason: unknown, passes: boolean): Promise<unknown> {
    if (this.over !== undefined) return this.over.reason;
    this.over = { reason };
    const { page } = this;
    this.page = undefined;
    if (page !== undefined && passes) await this.pass(page);
    page?.body.close();
    this.closed.abort();
    this.turn?.leave();
    if (this.cursor !== null) await this.pages.release(this.cursor);
    return reason;
  }

  /**
   * Reads the rest of `page` and keeps none of its rows. Its cursor stands behind them, and only with that one the
   * cluster releases what it holds for the pages after it: an OpenSearch node refuses every statement while 300 of its
   * search contexts are open, and keeps each that nobody released for a minute (measured on 3.8.0).
   *
   * It stops at a row of 1 MiB or more, for which nobody made room, and after `PASSED_PAGE_MS`. The cluster then lets
   * go of what it holds when its own time for that has passed.
   */
  private async pass({ body, reader }: OpenPage): Promise<void> {
    const late = setTimeout(() => body.close(), PASSED_PAGE_MS);
    try {
      // oxlint-disable-next-line no-await-in-loop -- one part after the other.
      for (let part = await body.read(); part !== null; part = await body.read()) {
        reader.take(part);
        if (reader.unfinished >= BATCH_MAX_BYTES || reader.rest > PAGE_ENVELOPE_MAX_MIB * MIB) return;
      }
      const text = reader.end();
      if (text !== null) this.cursor = this.pages.factsOf(text).cursor;
    } catch {
      // The page failed, or a read still waits for it, and nobody asks for its rows: the cursor before it is what there is
      // to release.
    } finally {
      clearTimeout(late);
    }
  }

  private async opened(): Promise<OpenPage> {
    // Where it is stopped in the line the request says so, in the words of any other; it is not sent then.
    this.turn ??= await this.pages.place(this.closed.signal).catch(() => undefined);
    const body = await this.pages.open(this.cursor, this.closed.signal);
    // Closed while the page was on its way, which nobody then reads.
    if (this.over !== undefined) {
      body.close();
      throw this.over.reason;
    }
    this.visited += 1;
    return { body, reader: jsonListReader(this.pages.rowsKey, this.pages.parse), bytes: 0, counted: 0 };
  }

  /** The rows that ended in `part` of the page's body. */
  private take(page: OpenPage, part: Buffer): readonly (readonly unknown[])[] {
    const { reader } = page;
    page.bytes += part.length;
    const rows = this.parsed(() => reader.take(part));
    for (const place of reader.textPlaces) this.textPlaces.add(place);
    if (!this.described) {
      const head = reader.head();
      if (head !== null) this.describe(this.pages.factsOf(head));
    }
    const counted = page.bytes - reader.unfinished - reader.rest;
    this.rowBytes += counted - page.counted;
    page.counted = counted;

    if (reader.rest > PAGE_ENVELOPE_MAX_MIB * MIB) throw new SearchTransportError("engine", ENVELOPE_TOO_LARGE);
    if (reader.unfinished > PAGE_MAX_BYTES) throw new SearchTransportError("engine", ROW_TOO_LARGE);
    if (rows.length > 0) this.announced = false;
    if (reader.unfinished >= BATCH_MAX_BYTES && !this.announced && this.fieldNames !== null) {
      this.announced = true;
      this.nextRowBytes = PAGE_MAX_BYTES;
    }

    const { fieldNames } = this;
    if (fieldNames === null) {
      this.dropped ||= rows.length > 0;
      return [];
    }
    this.rowCount += rows.length;
    return rows.map((row) => this.pages.cellsOf(fieldNames, row));
  }

  /** What `read` parses of the page's rows, whose text may be no JSON. */
  private parsed(read: () => unknown[]): unknown[] {
    try {
      return read();
    } catch (error) {
      throw error instanceof SyntaxError ? this.pages.unreadable() : error;
    }
  }

  private describe({ fieldNames, columnTypes }: SearchColumns): void {
    this.described = true;
    this.fieldNames = fieldNames;
    this.columnTypes = columnTypes;
  }

  /** Reads what the page says beside its rows, now that its body ended, and whether another follows. */
  private finish(page: OpenPage): void {
    this.page = undefined;
    const text = page.reader.end();
    if (text === null) throw this.pages.unreadable();
    const facts = this.pages.factsOf(text);
    if (!this.described) this.describe(facts);
    // Neither product sends columns after their rows, and the rows before them were not kept.
    else if (this.dropped && facts.fieldNames !== null) throw this.pages.unreadable();
    this.cursor = facts.cursor;
    if (facts.cursor === null) {
      this.ended = true;
      this.turn?.leave();
      return;
    }
    const endless = this.pages.endless(this.visited);
    if (endless !== null) throw endless;
  }
}
