/**
 * Searches made at random out of what the grammar allows, with the words the package looks for in every place where they
 * are none: in quotes, in backticks, in comments, in brackets and as names. The live check sends them to a server.
 */

import { readStatement } from "../../src/text";

/** A number the server ends by itself, so a word may stand right behind it. */
const ENDS_ITSELF = /^\d+(?:\.|[eE][+-])/;

/** `text` without its comments and without the white space the server's lexer does not need. */
export function tight(text: string): string {
  const statement = readStatement(text);
  let [sent, before] = ["", undefined as (typeof statement.pieces)[number] | undefined];
  for (const piece of statement.pieces) {
    const isWord = (kind: string | undefined): boolean => kind === "word" || kind === "number";
    const joins = isWord(before?.kind) && isWord(piece.kind) && !ENDS_ITSELF.test(before?.value ?? "");
    // The server reads what stands in ORDER BY once more, and takes `COUNT(*)DESC` for one name.
    const isOrder = before?.value === ")" && /^(?:asc|desc)$/i.test(piece.value);
    sent += (joins || isOrder ? " " : "") + statement.text.slice(piece.start, piece.end);
    before = piece;
  }
  return sent;
}

/** Numbers from 0 to 1 that are the same for the same `seed`. */
export function random(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
    return state / 2_147_483_648;
  };
}

export interface Search {
  readonly text: string;
  /** Whether it has a LIMIT of its own. */
  readonly limited: boolean;
  /** Its own max_matches. */
  readonly keeps: number | undefined;
}

/** A search over `big` of the live check's seed: `id`, `title`, `s`, `g`, `n` and `f`. */
export function search(next: () => number): Search {
  const one = <Value>(...values: readonly Value[]): Value => values[Math.floor(next() * values.length)] as Value;
  const maybe = (text: () => string): string => (next() < 0.4 ? text() : "");
  const space = (): string => one(" ", "  ", "\n", "\t", " /* LIMIT 5; ' */ ", "/* a * FACET n */ ", "\r\n");
  const word = (text: string): string => one(text, text.toLowerCase());
  const quoted = (): string =>
    one(
      "'word1 fox'",
      "'fox'",
      "'it\\'s LIMIT 1, 2 OPTION'",
      "'; SHOW META'",
      "'/* FACET'",
      "'FROM \\\\'",
      "'-- #'",
      "'`'",
    );
  const number = (): number | string =>
    one<number | string>(0, 1, 19, 20, 21, 999, 1_000, 1_001, "9007199254740993", "9223372036854775807", 100_000);
  const filter = (): string =>
    one(
      `n${space()}>${number()}`,
      `id IN${space()}(${number()},7,8)`,
      `f${space()}>1.5`,
      `f<=1e+3`,
      `(g=5 OR (n<${number()}))`,
      `\`g\`${space()}<=${number()}`,
      `MATCH(${quoted()})`,
      `s<>'OPTION max_matches=1'${space()}`,
    );
  const items = one(
    "id",
    "id, n",
    "*",
    "id, `g`, n*2 AS x",
    "id, IN(n,1,2) y",
    "id, REGEX(s,'LIMIT 3 FROM') z",
    "id, WEIGHT() w",
    "id, n*1.5",
  );
  const limited = next() < 0.3;
  const keeps = next() < 0.2 ? one(20, 999, 1_000, 1_001, 5_000) : undefined;
  const settings = [
    ...(keeps === undefined
      ? []
      : [`${one("max_matches", "MAX_MATCHES", "`max_matches`")}${maybe(space)}=${maybe(space)}${keeps}`]),
    ...(next() < 0.3 ? ["ranker=proximity"] : []),
    ...(next() < 0.2 ? ["field_weights=(title=10)"] : []),
    ...(next() < 0.2 ? ["comment='max_matches=5'"] : []),
  ];
  const facets = next() < 0.25;
  const parts = [
    word("SELECT"),
    items,
    word("FROM"),
    one("big", "`big`", "BIG"),
    ...(next() < 0.7 ? [word("WHERE"), filter(), ...(next() < 0.3 ? [word("AND"), filter()] : [])] : []),
    ...(next() < 0.8
      ? [word("ORDER"), word("BY"), one("id ASC", "g DESC, id ASC", "`id` DESC")]
      : [word("ORDER BY id ASC")]),
    ...(limited ? [word("LIMIT"), one("5", "3,4", `7${space()}OFFSET 2`, "0, 21")] : []),
    ...(settings.length > 0 ? [word("OPTION"), settings.join(`,${maybe(space)}`)] : []),
    ...(facets ? [word("FACET"), one("g", "g LIMIT 3", "g ORDER BY COUNT(*) DESC LIMIT 0,2")] : []),
    ...(!facets && next() < 0.1 ? ["/*+ NO_SECONDARYINDEX(id) */"] : []),
  ];
  const text = parts.map((part) => part + space()).join("");
  return { text: maybe(() => "/* first */ ") + text + maybe(() => ";"), limited, keeps };
}
