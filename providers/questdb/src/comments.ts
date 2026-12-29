/**
 * What the text of a run holds beside its statement, read as Studio reads it: by the package's grammar, which Studio
 * splits and confirms a statement by. QuestDB takes a quote and `--` inside a block comment for the start of a text and
 * of a line comment, where the grammar takes neither. Up to the first comment that holds one of them both read the same.
 */
import type { GrammarFacts } from "@libredb/provider-sdk/manifest";
import { grammarFromFacts, readSqlSpan } from "@libredb/provider-sdk/sql";
import manifest from "../libredb-provider.json" with { type: "json" };

const GRAMMAR = grammarFromFacts(manifest.engines[0]!.sqlText.grammar as unknown as GrammarFacts);

/** The spans of `text`, and undefined for a character that is code, each with where it starts and ends. */
function* pieces(text: string) {
  for (let at = 0; at < text.length;) {
    // What stands in brackets is code as well, where the SDK's reader answers it as one span.
    const span = text[at] === "[" ? null : readSqlSpan(text, at, GRAMMAR);
    const end = span?.end ?? at + 1;
    yield { kind: span?.kind, at, end };
    at = end;
  }
}

/** Whether QuestDB may read `text` as another statement than the editor does. */
export function readsDifferently(text: string): boolean {
  for (const { kind, at, end } of pieces(text)) {
    // Studio's readers take $$ for the start of a text, and the server for a part of a name. Inside quotes both read it.
    if (kind === "dollar-string") return true;
    if (kind === "block-comment" && /['"`]|--/.test(text.slice(at, end))) return true;
  }
  return false;
}

/** Whether anything but space and comments stands behind the first `;` that ends a statement. */
export function holdsAnother(text: string): boolean {
  let ended = false;
  for (const { kind, at, end } of pieces(text)) {
    if (kind === "line-comment" || kind === "block-comment") continue;
    if (ended && /[^; \t\r\n]/.test(text.slice(at, end))) return true;
    ended ||= text[at] === ";";
  }
  return false;
}
