/**
 * Names of several parts as the editor and the tree write them: joined by dots, each part bare or in double quotes with
 * a quote in it doubled. A namespace may nest, and the tree holds its whole name as one segment.
 *
 * A part is bare where it has letters, digits, `-` and `_` alone, and quoted otherwise. Both spellings of such a part
 * are read, and one is written, so one name has one spelling.
 */

/** The most parts a name may have. */
export const MAX_PARTS = 32;
/** The longest part, in UTF-16 code units. */
export const MAX_NAME = 1_024;

const PLAIN = /^[A-Za-z0-9_-]+$/;
const BARE = /[A-Za-z0-9_-]+/y;
const QUOTED = /"((?:[^"\p{Cc}]|"")+)"/uy;
const CONTROL = /\p{Cc}/u;

export const NAME_FORM =
  "Write a name as namespace.table, with a dot between its parts. A part with another sign than letters, digits, - and _ stands in double quotes, as in '\"a.b\".orders'.";

/** Whether `part` is a name Studio can show and ask for. */
export function isName(part: string): boolean {
  return part !== "" && part.length <= MAX_NAME && part.isWellFormed() && !CONTROL.test(part);
}

/** The parts of `text`, or undefined where it is no such spelling. */
export function partsOf(text: string): readonly string[] | undefined {
  if (!text.isWellFormed()) return undefined;
  const parts: string[] = [];
  for (let at = 0; ; at += 1) {
    const form = text[at] === '"' ? QUOTED : BARE;
    form.lastIndex = at;
    const match = form.exec(text);
    if (match === null || parts.length === MAX_PARTS) return undefined;
    const part = match[1]?.replaceAll('""', '"') ?? match[0];
    if (part.length > MAX_NAME) return undefined;
    parts.push(part);
    at = form.lastIndex;
    if (at === text.length) return parts;
    if (text[at] !== ".") return undefined;
  }
}

/** The one spelling of a name. */
export function spelled(parts: readonly string[]): string {
  return parts.map((part) => (PLAIN.test(part) ? part : `"${part.replaceAll('"', '""')}"`)).join(".");
}

/** The order of names: by code point, which is the order of the bytes of UTF-8. */
export function compareNames(left: string, right: string): number {
  return Buffer.compare(Buffer.from(left, "utf8"), Buffer.from(right, "utf8"));
}
