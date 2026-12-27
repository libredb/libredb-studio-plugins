/**
 * Redis's command redaction reader, at the function table's slot `/sqlText/redaction/reader` under the name the
 * manifest's `sqlText.redaction.reader` and the engine's granted redaction state, `redactionReader`: what the query
 * event log keeps of a statement under `redacted`. Ported verbatim from Studio's legacy reader
 * (`REDIS_REDACTION_READER`, src/lib/db/providers/keyvalue/redis-sql-grammar.ts at ee6a8a52f), over the package's own
 * reading of the text (`readRedisCommandText`), the one the console runs.
 *
 * Studio keeps the answer as the statement, masks the userinfo of a URI in each of its words, and fingerprints it.
 */
import { readRedisCommandText, readRedisJsonCommand } from "./command-text";

/** What stands for a value the reader does not keep, and for a text it keeps nothing of. */
const REDACTED_VALUE = "?";

/** A Redis command's name, upper-cased as the console sends it, and one `?` for each of its arguments. */
function commandShape(command: string, argumentCount: number): string {
  return [command.toUpperCase(), ...Array.from({ length: argumentCount }, () => REDACTED_VALUE)].join(" ");
}

/**
 * A Redis command's shape: the name of the one command the console would send, and a `?` for every argument, which
 * holds keys and values alike. A text that sends nothing (blank, only comments, a second command or an unclosed
 * quote) keeps nothing, and so does a JSON command the console would refuse.
 */
export function redactRedisCommand(text: string): string {
  const read = readRedisCommandText(text);
  if (read.kind === "plain") return commandShape(read.words[0], read.words.length - 1);
  if (read.kind !== "json") return REDACTED_VALUE;
  const json = readRedisJsonCommand(read.body);
  return "refusal" in json ? REDACTED_VALUE : commandShape(json.command, json.args.length);
}
