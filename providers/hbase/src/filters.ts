/**
 * The filters a scan carries, in HBase's filter language, each formed from typed arguments. A value stands there between
 * single quotes, a quote inside of it written twice, and every other byte as it is. No other module writes the language.
 */
import { behindPrefix, textHead } from "./bytes";

const text = (value: string): Buffer => Buffer.from(value, "latin1");
const QUOTE = 0x27;

/** `bytes` between quotes, behind `prefix`. */
function quoted(bytes: Buffer, prefix = ""): Buffer {
  const parts: Buffer[] = [text(`'${prefix}`)];
  let from = 0;
  for (let at = bytes.indexOf(QUOTE); at !== -1; at = bytes.indexOf(QUOTE, at + 1)) {
    parts.push(bytes.subarray(from, at + 1), text("'"));
    from = at + 1;
  }
  parts.push(bytes.subarray(from), text("'"));
  return Buffer.concat(parts);
}

const call = (name: string, ...args: readonly Buffer[]): Buffer =>
  Buffer.concat([text(`${name}(`), ...args.flatMap((arg, at) => (at === 0 ? [arg] : [text(","), arg])), text(")")]);

type Operator = "<" | "=" | ">=" | ">";
const compared = (name: "RowFilter" | "FamilyFilter" | "QualifierFilter", operator: Operator, bytes: Buffer): Buffer =>
  call(name, text(operator), quoted(bytes, "binary:"));

const joined = (filters: readonly Buffer[], word: string): Buffer =>
  Buffer.concat(filters.flatMap((filter, at) => (at === 0 ? [filter] : [text(word), filter])));
const inParentheses = (filter: Buffer): Buffer => Buffer.concat([text("("), filter, text(")")]);
/** Every filter at once, each in parentheses. */
export const all = (filters: readonly Buffer[]): Buffer => joined(filters.map(inParentheses), " AND ");
/** One filter that passes what any of `filters` passes. */
const any = (filters: readonly Buffer[]): Buffer => inParentheses(joined(filters, " OR "));

/** Leaves the values out of an answer. */
export const NAMES_ALONE: Buffer = call("KeyOnlyFilter");

/** A cell's place in its table. */
export interface Place {
  readonly row: Buffer;
  readonly family: Buffer;
  readonly qualifier: Buffer;
}

export const rowsFrom = (row: Buffer): Buffer => compared("RowFilter", ">=", row);

/** The cells behind `place`, those of its own column included where `again`. */
export function cellsBehind({ row, family, qualifier }: Place, again: boolean): Buffer {
  const sameRow = compared("RowFilter", "=", row);
  return any([
    compared("RowFilter", ">", row),
    inParentheses(joined([sameRow, compared("FamilyFilter", ">", family)], " AND ")),
    inParentheses(
      joined(
        [sameRow, compared("FamilyFilter", "=", family), compared("QualifierFilter", again ? ">=" : ">", qualifier)],
        " AND ",
      ),
    ),
  ]);
}

/** The cells behind `place` where no other row is read, which leaves its row out: an address holds a long one few times. */
export const cellsBehindInRow = ({ family, qualifier }: Omit<Place, "row">, again: boolean): Buffer =>
  any([
    compared("FamilyFilter", ">", family),
    inParentheses(
      joined(
        [compared("FamilyFilter", "=", family), compared("QualifierFilter", again ? ">=" : ">", qualifier)],
        " AND ",
      ),
    ),
  ]);

/** The cells of the named columns. One without a qualifier is its whole family. */
export function cellsOf(
  columns: readonly { readonly family: Buffer; readonly qualifier: Buffer | undefined }[],
): Buffer {
  return any(
    columns.map(({ family, qualifier }) => {
      const ofFamily = compared("FamilyFilter", "=", family);
      if (qualifier === undefined) return ofFamily;
      return inParentheses(joined([ofFamily, compared("QualifierFilter", "=", qualifier)], " AND "));
    }),
  );
}

/** Ends a scan at a row that is no text, which is not among those it answers. */
export const rowsBefore = (row: Buffer): readonly Buffer[] => [
  call("InclusiveStopFilter", quoted(row)),
  compared("RowFilter", "<", row),
];

/** The one row `row`, which is no text, and an end of the scan behind it. */
export const rowAlone = (row: Buffer): readonly Buffer[] => [
  call("InclusiveStopFilter", quoted(row)),
  compared("RowFilter", "=", row),
];

export interface Seek {
  readonly filter: Buffer;
  /** Where rows go on once none that `filter` passes is left, or undefined where none can. */
  readonly onward: Buffer | undefined;
}

/** The most bytes of a filter that seeks by several prefixes: a gateway may take no more than 8 KiB of an address. */
const MAX_SEEK = 3_600;

/** `head` with each byte behind it that is higher than `byte`. */
function* higher(head: Buffer, byte: number): Generator<Buffer> {
  for (let next = byte + 1; next < 256; next += 1) yield Buffer.concat([head, Buffer.from([next])]);
}

/**
 * The prefixes of `row` and of each row behind it that begins with its first `depth` bytes, in their order. Each ends in
 * a byte of 0x80 or more: a row that is one byte shorter is told to be before such a prefix, and not always before
 * another, since the length of a family's name stands behind a row, and is 127 at the most.
 */
function* prefixesFrom(row: Buffer, depth: number): Generator<Buffer> {
  const [first, second = 0] = [row[depth] as number, row[depth + 1]];
  const begun = row.subarray(0, depth + 1);
  if (second < 0x80) yield begun;
  else {
    yield row.subarray(0, depth + 2);
    yield* higher(begun, second);
  }
  yield* higher(row.subarray(0, depth), first);
}

/**
 * The filter that lets the server go straight to `row`, which is no text, from the longest text `row` begins with: a
 * list of the prefixes that begin at it and behind it, up to `stop`, as many as one address holds and one at the least.
 */
export function seekTo(row: Buffer, stop?: Buffer): Seek {
  const filters: Buffer[] = [];
  let onward: Buffer | undefined;
  let length = 0;
  for (const prefix of prefixesFrom(row, textHead(row).length)) {
    const filter = call("PrefixFilter", quoted(prefix));
    length += filter.length + " OR ".length;
    const isNeeded = stop === undefined || Buffer.compare(prefix, stop) < 0;
    if (filters.length > 0 && (length > MAX_SEEK || !isNeeded)) break;
    filters.push(filter);
    onward = behindPrefix(prefix);
  }
  return { filter: any(filters), onward };
}
