/**
 * The names a bracket may follow in a SELECT, taken from the source of 27.1.5, 29.9.0 and 32.1.3, which have the same
 * ones. A function an administrator loaded from a library has a name of its own, so it is none of these.
 */

const TABLE =
  "abs all any atan2 bigint bitdot bm25f ceil concat connection_id contains cos crc32 curdate current_user curtime database date date_add datediff date_format date_histogram date_range date_sub day dayname dayofweek dayofyear double exist exp fibonacci floor geodist geopoly2d greatest histogram hour hybrid_score idiv if in indexof integer interval knn_dist last_insert_id least length levenshtein ln log10 log2 lower madd max min min_top_sortval min_top_weight minute month monthname mul3 now packedfactors poly2d pow quarter query rand range rankfactors regex remap second sin sint sqrt substring_index time timediff to_string uint uint64 upper user utc_time utc_timestamp uuid_short version week year yearmonth yearmonthday yearweek zonespanlist";
const GRAMMAR =
  "avg count group_concat groupby knn match median_absolute_deviation percentile_ranks percentiles sum weight";
const HOOKS = "highlight snippet";
const TABLE_FUNCTION = "remove_repeats";
const HINTS = "columnarscan docidindex no_columnarscan no_docidindex no_secondaryindex secondaryindex";
/** Words of the grammar, which are no call. */
const BEFORE_A_BRACKET = "and between by div facet from in interval mod not on option or select values where";

const setOf = (...names: readonly string[]): ReadonlySet<string> => new Set(names.flatMap((each) => each.split(" ")));

/** The names in small letters. `HYBRID_MATCH` is not among them (read-only.ts). */
export const FUNCTIONS = setOf(TABLE, GRAMMAR, HOOKS, TABLE_FUNCTION, HINTS, BEFORE_A_BRACKET);

/** What the formula of a ranker may name beside them. */
export const RANKER_FUNCTIONS = setOf("bm25a max_window_hits top");

/** The rankers of the server's own; any other one is loaded from a library. */
export const RANKERS = setOf("bm25 expr export fieldmask matchany none proximity proximity_bm25 sph04 wordcount");
