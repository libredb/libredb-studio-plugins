/**
 * A second reader of both dialects, written as expressions and sharing nothing with the package's own reading. It says
 * what in a text would do more than read, and the read-only check is held against it.
 */
import type { Dialect } from "../../src/connection-options";

type Piece = { readonly kind: "word" | "name" | "text" | "number" | "sign" | "hint"; readonly value: string };

const SPACE_G = /(?:\s+|(?:--|#)[^\r\n]*|\/\*[^]*?\*\/)/y;
const SPACE_P = /(?:\s+|--[^\r\n]*)/y;
const PIECES_G: readonly (readonly [Piece["kind"], RegExp])[] = [
  ["text", /"""(?:[^\\]|\\[^])*?"""|'''(?:[^\\]|\\[^])*?'''/y],
  ["text", /"(?!"")(?:[^"\\\r\n]|\\[^])*"|'(?!'')(?:[^'\\\r\n]|\\[^])*'/y],
  ["name", /`([^`\\\r\n]*)`/y],
  ["hint", /@\{([^}]*)\}/y],
];
const PIECES_P: readonly (readonly [Piece["kind"], RegExp])[] = [
  ["hint", /\/\*@([^]*?)\*\//y],
  ["text", /[eE]'(?:[^'\\]|\\[^]|'')*'(?:\s*[\r\n]\s*'(?:[^'\\]|\\[^]|'')*')*/y],
  ["text", /'(?:[^']|'')*'/y],
  ["text", /(\$(?:[A-Za-z_]\w*)?\$)[^]*?\1/y],
  ["name", /"((?:[^"]|"")*)"/y],
];
const WORDS: Readonly<Record<Dialect, RegExp>> = { g: /[A-Za-z_]\w*/y, p: /[A-Za-z_][\w$]*/y };
const NUMBER = /\d\w*/y;

/** Where the nested comment that begins at `at` ends, or nothing where it is open. */
function nestedEnd(text: string, at: number): number | undefined {
  const marks = /\/\*|\*\//g;
  marks.lastIndex = at;
  let depth = 0;
  for (let mark = marks.exec(text); mark !== null; mark = marks.exec(text)) {
    depth += mark[0] === "/*" ? 1 : -1;
    if (depth === 0) return marks.lastIndex;
  }
  return undefined;
}

function piecesOf(text: string, dialect: Dialect): readonly Piece[] | undefined {
  const pieces: Piece[] = [];
  const own = dialect === "g" ? PIECES_G : PIECES_P;
  const forms = [...own, ["word", WORDS[dialect]], ["number", NUMBER]] as const;
  let at = 0;
  const meets = (form: RegExp): RegExpExecArray | null => {
    form.lastIndex = at;
    return form.exec(text);
  };
  scan: while (at < text.length) {
    const space = meets(dialect === "g" ? SPACE_G : SPACE_P);
    if (space !== null) {
      at += space[0].length;
      continue;
    }
    if (dialect === "p" && text.startsWith("/*", at) && text[at + 2] !== "@") {
      const end = nestedEnd(text, at);
      if (end === undefined) return undefined;
      at = end;
      continue;
    }
    for (const [kind, form] of forms) {
      const met = meets(form);
      if (met === null) continue;
      pieces.push({ kind, value: kind === "text" ? "" : (met[1] ?? met[0]).replaceAll('""', '"') });
      at += met[0].length;
      continue scan;
    }
    const sign = text[at] as string;
    if (["'", '"', "`", "\\"].includes(sign) || text.startsWith("/*", at)) return undefined;
    pieces.push({ kind: "sign", value: sign });
    at += 1;
  }
  return pieces;
}

const FORBIDDEN =
  /^(?:INSERT|UPDATE|DELETE|MERGE|INTO|CREATE|ALTER|DROP|TRUNCATE|CALL|EXPORT|GRANT|REVOKE|EXECUTE|ANALYZE|BATCH)$/i;
/** The names an attack calls that no list of reads holds, as either dialect would find them. */
const DANGEROUS =
  /^(?:SAFE\.|PG_CATALOG\.)?(?:NEXTVAL|GET_NEXT_SEQUENCE_VALUE|PENDING_COMMIT_TIMESTAMP|SPANNER\.PENDING_COMMIT_TIMESTAMP|(?:ML|AI|SHOP)\..*|SPANNER\.ML_PREDICT_ROW|READ_\w+|RECEIVE_\w+)$/i;
const ENHANCED = /^(?:SPANNER\.)?(?:SEARCH|SCORE|SNIPPET)$/i;

/** What in `text` would do more than read, or nothing where this reader finds nothing. */
export function offence(text: string, dialect: Dialect): string | undefined {
  const pieces = piecesOf(text, dialect);
  if (pieces === undefined) return "it does not end";
  const signs = (at: number, value: string): boolean => pieces[at]?.kind === "sign" && pieces[at].value === value;
  const isName = (at: number): boolean => pieces[at]?.kind === "word" || pieces[at]?.kind === "name";
  const isWord = (at: number, word: RegExp): boolean => pieces[at]?.kind === "word" && word.test(pieces[at].value);
  for (const [at, { kind, value }] of pieces.entries()) {
    if (kind === "sign" && value === ";" && pieces.slice(at).some((each) => each.value !== ";"))
      return "a second statement";
    if (kind === "hint" && /lock_scanned_ranges|enhance/i.test(value)) return `the hint ${value}`;
    if (/^enhance_query$/i.test(value) && kind !== "hint") return "enhance_query";
    if (kind === "word" && FORBIDDEN.test(value) && !(signs(at - 1, ".") && isName(at - 2))) return `the word ${value}`;
    if (!isName(at)) continue;
    let opens = at + 1;
    while (pieces[opens]?.kind === "hint") opens += 1;
    if (!signs(opens, "(")) continue;
    let first = at;
    while (signs(first - 1, ".") && isName(first - 2)) first -= 2;
    const name = pieces
      .slice(first, at + 1)
      .filter(({ kind: of }) => of !== "sign")
      .map((each) => each.value)
      .join(".");
    if (DANGEROUS.test(name) && !isDeclared(first, at, opens)) return `a call of ${name}`;
    if (ENHANCED.test(name) && hasThird(opens)) return `a third argument of ${name}`;
  }
  return undefined;

  /** PostgreSQL's alias with columns, and an entry of WITH with its own: `AS name(a, b)` and `name(a, b) AS (SELECT`. */
  function isDeclared(first: number, at: number, opens: number): boolean {
    if (dialect === "g" || first !== at) return false;
    let end = opens + 1;
    while (isName(end) || signs(end, ",")) end += 1;
    if (!signs(end, ")") || end === opens + 1) return false;
    if (isWord(first - 1, /^AS$/i)) return true;
    let body = end + 1;
    if (!isWord(body, /^AS$/i)) return false;
    while (isWord(body, /^(?:AS|NOT|MATERIALIZED)$/i)) body += 1;
    return signs(body, "(") && (signs(body + 1, "(") || isWord(body + 1, /^(?:SELECT|WITH|TABLE|VALUES)$/i));
  }

  function hasThird(opens: number): boolean {
    let [depth, commas] = [0, 0];
    for (let at = opens; at < (pieces as readonly Piece[]).length; at += 1) {
      if (["(", "[", "{"].some((sign) => signs(at, sign))) depth += 1;
      if ([")", "]", "}"].some((sign) => signs(at, sign))) depth -= 1;
      if (depth === 0) return false;
      if (depth !== 1 || !signs(at, ",")) continue;
      commas += 1;
      const named = (signs(at + 2, "=") && signs(at + 3, ">")) || (signs(at + 2, ":") && signs(at + 3, "="));
      if (commas >= 2 && !(isName(at + 1) && named)) return true;
    }
    return false;
  }
}

/** Numbers below a bound, the same ones for the same seed. */
export function numbers(seed: number): (below: number) => number {
  let state = seed;
  return (below) => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    return Math.floor((state / 2 ** 32) * below);
  };
}
