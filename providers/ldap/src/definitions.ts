/** The definitions of a schema in their written form (RFC 4512, section 4.1), as the servers write them. */

export interface Definition {
  /** Its number, or the word a server writes in the place of one. */
  readonly number: string;
  readonly names: readonly string[];
  /** What stands behind each of its words; a word alone has nothing behind it. */
  readonly fields: ReadonlyMap<string, readonly string[]>;
}

const TOKEN = /\s*(?:'([^']*)'|([()$])|([^\s()$']+))/y;
/** The words nothing stands behind. */
const ALONE: ReadonlySet<string> = new Set([
  "OBSOLETE",
  "SINGLE-VALUE",
  "COLLECTIVE",
  "NO-USER-MODIFICATION",
  "ABSTRACT",
  "STRUCTURAL",
  "AUXILIARY",
]);

interface Token {
  readonly sign: string | undefined;
  readonly text: string;
}

function tokensOf(text: string): readonly Token[] | undefined {
  const tokens: Token[] = [];
  const end = text.trimEnd().length;
  for (TOKEN.lastIndex = 0; TOKEN.lastIndex < end;) {
    const found = TOKEN.exec(text);
    if (found === null) return undefined;
    const [, quoted, sign, word] = found;
    // A quotation mark and a backslash stand in quotes by their numbers.
    const unquoted = quoted?.replace(/\\(27|5c)/gi, (_, pair: string) => (pair === "27" ? "'" : "\\"));
    tokens.push({ sign, text: unquoted ?? word ?? "" });
  }
  return tokens;
}

/** The definition `text` holds, or undefined where it does not read as one. */
export function parseDefinition(text: string): Definition | undefined {
  const tokens = tokensOf(text);
  if (tokens === undefined) return undefined;
  const [open, number, ...rest] = tokens;
  if (open?.sign !== "(" || number === undefined || number.sign !== undefined || rest.pop()?.sign !== ")") {
    return undefined;
  }
  const fields = new Map<string, readonly string[]>();
  for (let at = 0; at < rest.length;) {
    const word = rest[at] as Token;
    if (word.sign !== undefined) return undefined;
    at += 1;
    const values: string[] = [];
    const next = rest[at];
    if (next !== undefined && !ALONE.has(word.text)) {
      at += 1;
      if (next.sign === undefined) values.push(next.text);
      else {
        if (next.sign !== "(") return undefined;
        for (; rest[at] !== undefined && rest[at]?.sign !== ")"; at += 1) {
          const { sign, text: value } = rest[at] as Token;
          if (sign === "(") return undefined;
          if (sign === undefined) values.push(value);
        }
        if (rest[at] === undefined) return undefined;
        at += 1;
      }
    }
    if (!fields.has(word.text)) fields.set(word.text, values);
  }
  return { number: number.text, names: fields.get("NAME") ?? [], fields };
}
