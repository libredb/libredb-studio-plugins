/**
 * The header of a view's definition, `CREATE VIEW <catalog>.<schema>.<view> [SECURITY DEFINER | INVOKER] AS`: which
 * view a text names, and whose rights it says the view runs with.
 */
import { readSqlSpan, readSqlWord } from "@libredb/provider-sdk/sql";
import { TRINO_READING } from "./reading";

export interface ViewHeader {
  /** The three names, folded to lower case as the server folds a name, a quoted one too (measured on 0.300 and 0.287). */
  readonly names: readonly string[];
  /** Whose rights the view runs with, its owner's or its reader's, or undefined where the text does not say. */
  readonly security: "DEFINER" | "INVOKER" | undefined;
}

/** Why a view whose text states no security is not edited: the text applied would have the server choose it. */
export const NO_SECURITY_REASON =
  "This server's text of a view does not say whose rights it runs with, so an edit could change them. Run your own CREATE OR REPLACE VIEW in the editor.";

/** The header `text` begins with after `keywords`, or null where it begins otherwise. */
export function readViewHeader(text: string, keywords: readonly string[]): ViewHeader | null {
  let at = 0;
  const skipTrivia = (): void => {
    for (;;) {
      const span = readSqlSpan(text, at, TRINO_READING);
      if (span === null || !["whitespace", "line-comment", "block-comment"].includes(span.kind)) return;
      at = span.end;
    }
  };
  /** The word at the place, upper-cased, stepped over where it is `expected`. */
  const take = (expected: string): boolean => {
    skipTrivia();
    const word = readSqlWord(text, at);
    if (word === null || word.text !== expected) return false;
    at = word.end;
    return true;
  };
  const takeName = (): string | null => {
    skipTrivia();
    const start = at;
    const span = readSqlSpan(text, at, TRINO_READING);
    if (span?.kind === "quoted-identifier" && span.terminated && text[at] === '"') {
      at = span.end;
      return text
        .slice(start + 1, at - 1)
        .replaceAll('""', '"')
        .toLowerCase();
    }
    const word = readSqlWord(text, at);
    if (word === null) return null;
    at = word.end;
    return text.slice(start, at).toLowerCase();
  };

  for (const keyword of keywords) if (!take(keyword)) return null;
  const names: string[] = [];
  for (let part = 0; part < 3; part += 1) {
    if (part > 0) {
      skipTrivia();
      if (text[at] !== ".") return null;
      at += 1;
    }
    const name = takeName();
    if (name === null) return null;
    names.push(name);
  }
  let security: ViewHeader["security"];
  if (take("SECURITY")) {
    if (take("DEFINER")) security = "DEFINER";
    else if (take("INVOKER")) security = "INVOKER";
    else return null;
  }
  return take("AS") ? { names, security } : null;
}
