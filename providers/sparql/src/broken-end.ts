/**
 * What a server wrote behind the rows of an answer it could not finish. It has sent its status by then, so some write
 * the reason into the body, in the place of the next row.
 */

/** How many of the last bytes of an answer are kept to look for it. */
const TAIL_BYTES = 65_536;

/** The last bytes of an answer that comes in parts, however small these are. */
export class Tail {
  private readonly ring = Buffer.alloc(TAIL_BYTES);
  private at = 0;
  private full = false;

  take(part: Buffer): void {
    const last = part.subarray(-TAIL_BYTES);
    const copied = last.copy(this.ring, this.at);
    last.copy(this.ring, 0, copied);
    this.full ||= this.at + last.length >= TAIL_BYTES;
    this.at = (this.at + last.length) % TAIL_BYTES;
  }

  /** Whether these are all bytes that came. */
  get isWhole(): boolean {
    return !this.full;
  }

  text(): string {
    const older = this.full ? this.ring.subarray(this.at) : Buffer.alloc(0);
    return Buffer.concat([older, this.ring.subarray(0, this.at)]).toString("utf8");
  }
}

const BLANK = /[ \t\r\n]+/y;
const LITERAL = /(?:true|false|null|-?[0-9]+(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?)(?![A-Za-z0-9])/y;

/** Where the string that `from` is inside of ends, or -1 where it does not. */
function endOfString(text: string, from: number): number {
  for (let at = from; at < text.length; at += 1) {
    if (text[at] === "\\") at += 1;
    else if (text[at] === '"') return at + 1;
  }
  return -1;
}

interface Stop {
  /** Where the text stops being JSON: its length and more where it does not. */
  readonly at: number;
  /** The end of the last string or sign before that. */
  readonly behind: number;
}

/** Where `text` stops being the signs of JSON, read from a place outside or inside of a string. */
function stopOf(text: string, inString: boolean): Stop {
  let at = inString ? endOfString(text, 0) : 0;
  if (at === -1) return { at: 0, behind: text.length };
  let behind = at;
  while (at < text.length) {
    if ("{}[],:".includes(text[at] as string)) behind = at += 1;
    else if (text[at] === '"') {
      const end = endOfString(text, at + 1);
      if (end === -1) return { at, behind: text.length };
      behind = at = end;
    } else {
      const pattern = [BLANK, LITERAL].find((each) => {
        each.lastIndex = at;
        return each.test(text);
      });
      if (pattern === undefined) return { at, behind };
      at = pattern.lastIndex;
    }
  }
  return { at: Number.POSITIVE_INFINITY, behind: text.length };
}

/**
 * What stands behind the last JSON of `tail`, the end of a text whose beginning may be cut off, undefined for nothing.
 * It is not known whether the cut is in a string, and read the wrong way the text stops being JSON at once.
 */
export function wordsBehindJson(tail: string): string | undefined {
  const [outside, inside] = [stopOf(tail, false), stopOf(tail, true)];
  const { behind } = inside.at > outside.at ? inside : outside;
  return tail.slice(behind).trim() || undefined;
}
