/**
 * The functions the package knows to be reads: every name of Google's two pages of functions as of 2026-12-29, without
 * those that ask a model, move a sequence or belong to a write. A function that is not here is refused on a read-only
 * connection, a user's own among them, since that can be a remote one that sends its arguments away.
 *
 * The page of each function was read for an argument that names an address, a model, a connection, a file or a secret.
 * None has one. `enhance_query` of the full-text functions has other work done, and is refused by itself.
 */
import type { Dialect } from "./connection-options";

const listed = (names: string): ReadonlySet<string> => new Set(names.trim().split(/\s+/));

/** GoogleSQL's in capitals, since letter case makes no difference there; PostgreSQL's as they are written. */
export const READ_FUNCTIONS: Readonly<Record<Dialect, ReadonlySet<string>>> = Object.freeze({
  g: listed(`
  ABS ACOS ACOSH ADDDATE ANY_VALUE APPROX_COSINE_DISTANCE APPROX_COUNT_DISTINCT APPROX_DOT_PRODUCT
  APPROX_EUCLIDEAN_DISTANCE ARRAY ARRAY_AGG ARRAY_CONCAT ARRAY_CONCAT_AGG ARRAY_FILTER ARRAY_FIRST ARRAY_INCLUDES
  ARRAY_INCLUDES_ALL ARRAY_INCLUDES_ANY ARRAY_IS_DISTINCT ARRAY_LAST ARRAY_LENGTH ARRAY_MAX ARRAY_MIN
  ARRAY_REVERSE ARRAY_SLICE ARRAY_TO_STRING ARRAY_TRANSFORM ASIN ASINH ATAN ATAN2 ATANH AVG BIT_AND BIT_COUNT
  BIT_OR BIT_REVERSE BIT_XOR BOOL BOOL_ARRAY BYTE_LENGTH CAST CEIL CEILING CHARACTER_LENGTH CHAR_LENGTH COALESCE
  CODE_POINTS_TO_BYTES CODE_POINTS_TO_STRING CONCAT COS COSH COSINE_DISTANCE COUNT COUNTIF CURRENT_DATE
  CURRENT_TIMESTAMP DATE DATE_ADD DATE_DIFF DATE_FROM_UNIX_DATE DATE_SUB DATE_TRUNC DEBUG_TOKENLIST
  DESTINATION_NODE_ID DIV DOT_PRODUCT EDGES ELEMENT_DEFINITION_NAME ELEMENT_ID ENDS_WITH ERROR EUCLIDEAN_DISTANCE
  EXP EXTRACT FARM_FINGERPRINT FLOAT32 FLOAT32_ARRAY FLOAT64 FLOAT64_ARRAY FLOOR FORMAT FORMAT_DATE
  FORMAT_TIMESTAMP FROM_BASE32 FROM_BASE64 FROM_HEX GENERATE_ARRAY GENERATE_DATE_ARRAY GENERATE_UUID
  GET_INTERNAL_SEQUENCE_STATE GREATEST HLL_COUNT.EXTRACT HLL_COUNT.INIT HLL_COUNT.MERGE HLL_COUNT.MERGE_PARTIAL
  IEEE_DIVIDE IF IFNULL INT64 INT64_ARRAY IS_ACYCLIC IS_FIRST IS_INF IS_NAN IS_SIMPLE IS_TRAIL JSON_ARRAY
  JSON_ARRAY_APPEND JSON_ARRAY_INSERT JSON_CONTAINS JSON_KEYS JSON_OBJECT JSON_QUERY JSON_QUERY_ARRAY JSON_REMOVE
  JSON_SET JSON_STRIP_NULLS JSON_TYPE JSON_VALUE JSON_VALUE_ARRAY JUSTIFY_DAYS JUSTIFY_HOURS JUSTIFY_INTERVAL
  LABELS LAX_BOOL LAX_FLOAT64 LAX_INT64 LAX_STRING LCASE LEAST LENGTH LN LOG LOG10 LOGICAL_AND LOGICAL_OR LOWER
  LPAD LTRIM MAKE_INTERVAL MAX MIN MOD NET.HOST NET.IPV4_FROM_INT64 NET.IPV4_TO_INT64 NET.IP_FROM_STRING
  NET.IP_NET_MASK NET.IP_TO_STRING NET.IP_TRUNC NET.PUBLIC_SUFFIX NET.REG_DOMAIN NET.SAFE_IP_FROM_STRING NEW_UUID
  NODES NORMALIZE NORMALIZE_AND_CASEFOLD NULLIF NULLIFZERO OCTET_LENGTH PARSE_DATE PARSE_JSON PARSE_TIMESTAMP PATH
  PATH_FIRST PATH_LAST PATH_LENGTH POW POWER PROPERTY_NAMES REGEXP_CONTAINS REGEXP_EXTRACT REGEXP_EXTRACT_ALL
  REGEXP_REPLACE REPEAT REPLACE REPLACE_FIELDS REVERSE ROUND RPAD RTRIM SAFE_ADD SAFE_CAST
  SAFE_CONVERT_BYTES_TO_STRING SAFE_DIVIDE SAFE_MULTIPLY SAFE_NEGATE SAFE_SUBTRACT SAFE_TO_JSON SCORE SCORE_NGRAMS
  SEARCH SEARCH_NGRAMS SEARCH_SUBSTRING SESSION_USER SHA1 SHA256 SHA512 SIGN SIN SINH SNIPPET SOUNDEX
  SOURCE_NODE_ID SPANNER_SYS.DISTRIBUTION_PERCENTILE SPLIT SPLIT_SUBSTR SQRT STARTS_WITH STDDEV STDDEV_SAMP STRING
  STRING_AGG STRING_ARRAY STRPOS SUBDATE SUBSTR SUBSTRING SUM TAN TANH TIMESTAMP TIMESTAMP_ADD TIMESTAMP_DIFF
  TIMESTAMP_MICROS TIMESTAMP_MILLIS TIMESTAMP_SECONDS TIMESTAMP_SUB TIMESTAMP_TRUNC TOKEN TOKENIZE_BOOL
  TOKENIZE_FULLTEXT TOKENIZE_JSON TOKENIZE_NGRAMS TOKENIZE_NUMBER TOKENIZE_SUBSTRING TOKENLIST_CONCAT TO_BASE32
  TO_BASE64 TO_CODE_POINTS TO_HEX TO_JSON TO_JSON_STRING TRIM TRUNC UCASE UNIX_DATE UNIX_MICROS UNIX_MILLIS
  UNIX_SECONDS UPPER VARIANCE VAR_SAMP ZEROIFNULL ZSTD_COMPRESS ZSTD_DECOMPRESS_TO_BYTES ZSTD_DECOMPRESS_TO_STRING
  `),
  p: listed(`
  abs acos array array_agg array_cat array_length array_to_string array_upper asin atan atan2 avg bit_and bit_or
  bool_and bool_or btrim cast ceil coalesce concat cos count current_date current_timestamp date_trunc dexp div
  dlog1 dlog10 dpow dsqrt every exp extract floor gen_random_uuid generate_series greatest hll_count.extract
  hll_count.init hll_count.merge hll_count.merge_partial jsonb_array_elements jsonb_build_array jsonb_build_object
  jsonb_extract_path jsonb_extract_path_text jsonb_insert jsonb_object_keys jsonb_set jsonb_set_lax
  jsonb_strip_nulls jsonb_typeof justify_days justify_hours justify_interval least length like ln log lower lpad
  ltrim make_date make_interval max min mod now nullif pg.ilike pg.not_ilike power quote_ident regexp_match
  regexp_replace regexp_split_to_array repeat replace reverse round rpad rtrim sha256 sha512 sign sin
  spanner.approx_cosine_distance spanner.approx_count_distinct spanner.approx_dot_product
  spanner.approx_euclidean_distance spanner.bit_reverse spanner.bool_array spanner.cosine_distance spanner.date
  spanner.date_bin spanner.debug_tokenlist spanner.dot_product spanner.euclidean_distance spanner.farm_fingerprint
  spanner.float32_array spanner.float64_array spanner.generate_uuid spanner.get_internal_sequence_state
  spanner.int64_array spanner.jsonb_query_array spanner.score spanner.score_ngrams spanner.search
  spanner.search_ngrams spanner.search_substring spanner.snippet spanner.soundex spanner.split_substr
  spanner.string_array spanner.timestamptz_add spanner.timestamptz_subtract spanner.token spanner.tokenize_bool
  spanner.tokenize_fulltext spanner.tokenize_jsonb spanner.tokenize_ngrams spanner.tokenize_number
  spanner.tokenize_substring spanner.tokenlist_concat spanner_sys.distribution_percentile sqrt starts_with
  string_agg strpos substr substring sum tan textcat to_char to_date to_jsonb to_number to_timestamp trunc unnest
  upper
  `),
});

const MODEL = "asks a model, at an address and billed apart";
const SEQUENCE = "moves a sequence";
const WRITE = "belongs to a write";

/** The documented functions that are no reads, and why. */
export const OTHER_FUNCTIONS: Readonly<Record<Dialect, ReadonlyMap<string, string>>> = Object.freeze({
  g: new Map([
    ["ML.PREDICT", MODEL],
    ["AI.CLASSIFY", MODEL],
    ["AI.IF", MODEL],
    ["AI.SCORE", MODEL],
    ["GET_NEXT_SEQUENCE_VALUE", SEQUENCE],
    ["PENDING_COMMIT_TIMESTAMP", WRITE],
  ]),
  p: new Map([
    ["spanner.ml_predict_row", MODEL],
    ["nextval", SEQUENCE],
    ["spanner.pending_commit_timestamp", WRITE],
  ]),
});

/** The functions with an argument `enhance_query` behind their second one, which has a place as well as a name. */
export const ENHANCED_FUNCTIONS: ReadonlySet<string> = new Set([
  "SEARCH",
  "SCORE",
  "SNIPPET",
  "spanner.search",
  "spanner.score",
  "spanner.snippet",
]);

/**
 * The words a bracket follows without a call, wherever they stand: the dialect reserves them, or the server takes none
 * for a function's name. A word that can name one is read by its place, in `bracket-words.ts`.
 */
export const BRACKET_WORDS: Readonly<Record<Dialect, ReadonlySet<string>>> = Object.freeze({
  g: listed(`
  ALL AND ANY ARRAY AS BETWEEN BY CASE DISTINCT ELSE EXCEPT EXISTS FOR FROM GRAPH_TABLE HAVING IN INTERSECT
  INTERVAL IS JOIN LATERAL LIKE LIMIT NOT OFFSET ON OR ORDINAL OVER SAFE_OFFSET SAFE_ORDINAL SELECT SOME STRUCT THEN
  UNION UNNEST USING WHEN WHERE WINDOW WITH
  `),
  p: listed(`
  ALL AND ANY ARRAY AS BETWEEN CASE CHAR CHARACTER DECIMAL DISTINCT ELSE EXCEPT EXISTS FROM GROUPING HAVING IN
  INTERSECT INTERVAL LATERAL LIMIT NOT NUMERIC OFFSET ON OR ROW SELECT SOME THEN TIMESTAMP UNION USING VALUES VARCHAR
  WHEN WHERE WINDOW WITH
  `),
});

/** The hints that say how a query is run and take no lock. */
export const READ_HINTS: ReadonlySet<string> = listed(`
  ALLOW_DISTRIBUTED_MERGE ALLOW_TIMESTAMP_PREDICATE_PUSHDOWN AUTO_PARAMETER BATCH_MODE DISABLE_INLINE EXECUTION_METHOD
  FORCE_INDEX FORCE_INDEX_UNION FORCE_JOIN_ORDER GROUPBY_SCAN_OPTIMIZATION GROUP_METHOD HASH_JOIN_BUILD_SIDE
  HASH_JOIN_EXECUTION INDEX_STRATEGY JOIN_METHOD OPTIMIZER_STATISTICS_PACKAGE OPTIMIZER_VERSION RANDOMIZE_QUERY_ROOT
  SCAN_METHOD SEEKABLE_KEY_SIZE USE_ADDITIONAL_PARALLELISM USE_UNENFORCED_FOREIGN_KEY
`);
