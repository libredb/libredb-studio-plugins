/**
 * What the package knows of the server's functions and table modules, from the lists rqlite 8.43.4, 9.4.5 and 10.11.1
 * answer. A function can act on the server from inside a SELECT, so a read-only connection calls none that does, and
 * names none that this package does not know: a node may load extensions of its own.
 */
import { ask } from "./answer";
import type { Send } from "./client";
import { notRqlite } from "./errors";
import { isSign, type Token } from "./texts";

/** The functions that act on the server: they load code, change who may sign in, write a log or an index. */
export const EFFECTS: ReadonlySet<string> = new Set([
  "auth_enabled",
  "auth_user_add",
  "auth_user_change",
  "auth_user_delete",
  "authenticate",
  "fts3_tokenizer",
  "load_extension",
  "optimize",
  "sqlite_log",
]);

/** The functions and operators that read or compute, in lower case. */
export const READS: ReadonlySet<string> = new Set(
  `
-> ->> abs avg bm25 changes char coalesce concat concat_ws count cume_dist current_date current_time
current_timestamp date datetime dense_rank first_value format fts5 fts5_get_locale fts5_insttoken fts5_locale
fts5_source_id geopoly_area geopoly_bbox geopoly_blob geopoly_ccw geopoly_contains_point geopoly_debug
geopoly_group_bbox geopoly_json geopoly_overlap geopoly_regular geopoly_svg geopoly_within geopoly_xform glob
group_concat hex highlight if ifnull iif instr json json_array json_array_insert json_array_length
json_error_position json_extract json_group_array json_group_object json_insert json_object json_patch json_pretty
json_quote json_remove json_replace json_set json_type json_valid jsonb jsonb_array jsonb_array_insert jsonb_extract
jsonb_group_array jsonb_group_object jsonb_insert jsonb_object jsonb_patch jsonb_remove jsonb_replace jsonb_set
julianday lag last_insert_rowid last_value lead length like likelihood likely lower ltrim match matchinfo max min
nth_value ntile nullif octet_length offsets percent_rank printf quote random randomblob rank replace round
row_number rtreecheck rtreedepth rtreenode rtrim sign snippet sqlite_compileoption_get sqlite_compileoption_used
sqlite_source_id sqlite_version strftime string_agg substr substring subtype sum time timediff total total_changes
trim typeof unhex unicode unistr unistr_quote unixepoch unlikely upper zeroblob
`
    .trim()
    .split(/\s+/),
);

/** The modules whose tables read, or need a CREATE of their own first. */
export const MODULES: ReadonlySet<string> = new Set(
  "dbstat fts3 fts3tokenize fts4 fts4aux fts5 fts5vocab geopoly json_each json_tree rtree rtree_i32".split(" "),
);

/** The most names one server lists. */
const MAX_NAMES = 5_000;
const LIST = "SELECT name FROM pragma_function_list UNION SELECT name FROM pragma_module_list";

/** The names of the server's functions and modules this package does not know, in lower case. */
export async function listUnknown(send: Send): Promise<ReadonlySet<string>> {
  const names = (await ask(send, LIST, "name")).map(({ name }) => name);
  if (names.length === 0 || names.length > MAX_NAMES || !names.every((name) => typeof name === "string")) {
    throw notRqlite();
  }
  return new Set(
    names
      .map((name) => name.toLowerCase())
      // The gate has read each PRAGMA that stands as a table (gate.ts).
      .filter((name) => !READS.has(name) && !EFFECTS.has(name) && !MODULES.has(name) && !name.startsWith("pragma_")),
  );
}

/** The first function with an effect that is called: its name, in any quotes, stands before a bracket. */
export function effectIn(tokens: readonly Token[]): string | undefined {
  return tokens
    .filter(({ kind }, at) => kind !== "sign" && isSign(tokens[at + 1], "("))
    .map(({ value }) => value.toLowerCase())
    .find((name) => EFFECTS.has(name));
}

/** The first of the `unknown` names that stands in a text, anywhere: an operator or a table is named without a bracket. */
export function unknownIn(tokens: readonly Token[], unknown: ReadonlySet<string>): string | undefined {
  return tokens.map(({ value }) => value.toLowerCase()).find((name) => unknown.has(name));
}
