/**
 * Names of several parts as Dremio writes them: joined by dots, each bare or in double quotes with a quote in it
 * doubled. Context is one, and so are the folders between a source and a table, which the tree holds as one segment.
 */

/** The most names a path of Context or of folders may have. */
export const MAX_PARTS = 16;
/** The longest name, in UTF-16 code units. */
export const MAX_NAME = 1_024;

/** What may stand without quotes: a dot would end the name, a quote begin one. */
const BARE = /[^."\p{Cc}\s](?:[^."\p{Cc}]*[^."\p{Cc}\s])?/uy;
const QUOTED = /"((?:[^"\p{Cc}]|"")+)"/uy;
const PLAIN = /^[A-Za-z_][A-Za-z0-9_]*$/;

export function quoteName(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

/** The names of `text`, or undefined where it is no such spelling. */
export function namesOf(text: string): readonly string[] | undefined {
  if (!text.isWellFormed()) return undefined;
  const names: string[] = [];
  for (let at = 0; ; at += 1) {
    const form = text[at] === '"' ? QUOTED : BARE;
    form.lastIndex = at;
    const match = form.exec(text);
    if (match === null || names.length === MAX_PARTS) return undefined;
    const name = match[1]?.replaceAll('""', '"') ?? match[0];
    if (name.length > MAX_NAME) return undefined;
    names.push(name);
    at = form.lastIndex;
    if (at === text.length) return names;
    if (text[at] !== ".") return undefined;
  }
}

/**
 * The spelling of `names` that stands in a path of the tree. Every name is quoted, since a bare one may be a word of
 * Dremio's own, and Studio writes this text into statements as it is.
 */
export function spelled(names: readonly string[]): string {
  return names.map(quoteName).join(".");
}

/** The names as a reader sees them: quoted only where a dot or a sign in one of them would mislead. */
export function shownNames(names: readonly string[]): string {
  return names.map((name) => (PLAIN.test(name) ? name : quoteName(name))).join(".");
}

/** Whether both are the same names: Dremio finds a name without regard to case. */
export function sameNames(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((name, at) => name.toLowerCase() === right[at]?.toLowerCase());
}
