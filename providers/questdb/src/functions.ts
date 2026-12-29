/**
 * What the package knows of the server's functions, from the lists `functions()` answers on QuestDB 9.3.5, 9.4.3, 10.0.1
 * and 10.4.0. A function can act on the server from inside a SELECT, so a read-only connection names none that does, and
 * none that this package does not know: a newer server may have one more.
 *
 * A quoted name is no function to the server, so a name is found by its letters alone.
 */
import { ask } from "./answer";
import type { Send } from "./client";
import { notQuestdb } from "./errors";

/** The functions that act on the server: they end a statement, write a log or change what the server holds in memory. */
export const EFFECTS: readonly string[] = Object.freeze([
  "cancel_query",
  "dump_memory_usage",
  "dump_thread_stacks",
  "flush_query_cache",
  "hydrate_table_metadata",
  "reload_config",
  "rnd_log",
  "simulate_crash",
  "simulate_warnings",
]);

/** The functions and operators that read or compute, in lower case. */
export const READS: ReadonlySet<string> = new Set(
  `
: << <<= >> >>= __lateral_limit __timestamp_key_eq abs acos all_tables and approx_count_distinct approx_median
approx_percentile arg_max arg_min array array_agg array_avg array_build array_count array_cum_sum array_elem_avg
array_elem_max array_elem_min array_elem_sum array_max array_min array_position array_reverse array_sort
array_stddev array_stddev_pop array_stddev_samp array_sum asin atan atan2 avg bar base64 between bit_and bit_or
bit_xor bool_and bool_or build cadence case cast ceil ceiling checkpoint_status coalesce concat corr cos cot count
count_distinct covar_pop covar_samp cume_dist current_catalog current_data_id current_database current_schema
current_schemas current_setting current_user date_trunc dateadd datediff day day_of_week day_of_week_sunday_first
days_in_month degrees dense_rank dim_length dot_product exp export_activity export_files extract files first
first_not_null first_value flatten floor format_type from_base64 functions generate_series geo_distance_meters
geo_within_radius_latlon geomean glob greatest grouping grouping_id haversine_dist_deg hour ilike import_files in
information_schema._pg_expandarray information_schema.character_sets information_schema.columns
information_schema.key_column_usage information_schema.questdb_columns information_schema.referential_constraints
information_schema.table_constraints information_schema.tables insertion_point interval interval_end interval_start
isordered is_end_of_month is_leap_year json_extract keywords ksum kurtosis kurtosis_pop kurtosis_samp l2price lag
last last_not_null last_value lead least left length length_bytes like list live_views ln log long_sequence lower
lpad ltrim lttb m4 make_geohash materialized_views matmul max md5 memory_metrics micros mid millis min minmax minute
mode month nanos netmask not now now_ns nsum nth_value ntile nullif or parquet_scan percent_rank percentile_cont
percentile_disc pg_advisory_unlock_all pg_attrdef pg_attribute pg_catalog.age pg_catalog.current_database
pg_catalog.current_schema pg_catalog.current_schemas pg_catalog.pg_attrdef pg_catalog.pg_attribute
pg_catalog.pg_class pg_catalog.pg_database pg_catalog.pg_description pg_catalog.pg_extension pg_catalog.pg_get_expr
pg_catalog.pg_get_keywords pg_catalog.pg_get_partkeydef pg_catalog.pg_get_userbyid pg_catalog.pg_index
pg_catalog.pg_inherits pg_catalog.pg_is_in_recovery pg_catalog.pg_locks pg_catalog.pg_namespace pg_catalog.pg_roles
pg_catalog.pg_shdescription pg_catalog.pg_table_is_visible pg_catalog.pg_type pg_catalog.txid_current
pg_catalog.version pg_class pg_database pg_description pg_enum pg_extension pg_get_expr pg_get_keywords
pg_get_partkeydef pg_index pg_inherits pg_is_in_recovery pg_locks pg_namespace pg_postmaster_start_time pg_proc
pg_range pg_roles pg_type pi position power quantile_cont quantile_disc query_activity quote_ident radians rank
read_parquet reader_pool regexp_replace regr_intercept regr_r2 regr_slope replace right rnd_bin rnd_boolean rnd_byte
rnd_char rnd_date rnd_decimal rnd_double rnd_double_array rnd_float rnd_geohash rnd_int rnd_interval rnd_ipv4
rnd_long rnd_long256 rnd_short rnd_str rnd_symbol rnd_symbol_weighted rnd_symbol_zipf rnd_timestamp rnd_timestamp_ns
rnd_uuid4 rnd_varchar round round_down round_half_even round_up row_number rpad rtrim sdt second session_user sha1
sha256 shift sign sin size_pretty skewness skewness_pop skewness_samp sleep sparkline split_part spread spread_bps
sqrt starts_with stddev stddev_pop stddev_samp string_agg string_distinct_agg strpos substring sum switch sysdate
systimestamp systimestamp_ns table_columns table_partitions table_storage table_writer_metrics tables tan
timestamp_ceil timestamp_floor timestamp_floor_utc timestamp_sequence timestamp_sequence_ns timestamp_shuffle
to_char to_date to_long128 to_long256 to_lowercase to_pg_date to_str to_timestamp to_timestamp_ns to_timezone
to_uppercase to_utc to_uuid today tomorrow touch transpose trim twap txid_current typeof uniform upper var_pop
var_samp variance version views vwap wait_wal_table wal_tables wal_transactions week_of_year weighted_avg
weighted_stddev weighted_stddev_freq weighted_stddev_rel within within_box within_radius wmid writer_pool year
yesterday
`
    .trim()
    .split(/\s+/),
);

/** The most names one server lists, and the longest of them. */
const MAX_FUNCTIONS = 5_000;
const MAX_NAME = 255;
const isName = (name: unknown): name is string => typeof name === "string" && name !== "" && name.length <= MAX_NAME;

/** What the server calls its functions, each once. */
export async function listFunctions(send: Send): Promise<readonly string[]> {
  const rows = await ask(send, `SELECT DISTINCT name FROM functions() LIMIT ${MAX_FUNCTIONS + 1}`);
  const names = rows.map(({ name }) => name);
  if (names.length === 0 || names.length > MAX_FUNCTIONS || !names.every(isName)) throw notQuestdb();
  return names;
}

/**
 * The text in the letters the server compares a function's name in. It lower-cases one character at a time, so a capital
 * I with a dot is an i to it, which `toLowerCase` writes as two characters.
 */
const folded = (text: string): string => text.replaceAll("\u0130", "i").toLowerCase();

/** The first function of `EFFECTS` whose name stands anywhere in `text`. */
export function effectIn(text: string): string | undefined {
  const searched = folded(text);
  return EFFECTS.find((name) => searched.includes(name));
}

/**
 * The first function of `listed` that stands in `text` and that this package does not know. One in a schema is found by
 * its last word, since the text may write the rest with spaces, and an operator by its signs.
 */
export function unknownIn(text: string, listed: readonly string[]): string | undefined {
  const searched = folded(text);
  const words = new Set(searched.match(/[\p{L}\p{N}_]+/gu));
  return listed.find((name) => {
    const lower = folded(name);
    if (READS.has(lower) || EFFECTS.includes(lower)) return false;
    const word = /[\p{L}\p{N}_]+$/u.exec(lower)?.[0];
    return word === undefined ? searched.includes(lower) : words.has(word);
  });
}
