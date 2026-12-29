/**
 * The names a parenthesis may stand behind on a read-only connection. A name that is in neither list is refused, one
 * the server gets in a later version and one a user installed among them.
 *
 * A server lets a user install a function under any name it has no use for itself, so a name of a later version counts
 * only where the connected server states that version.
 */

const words = (text: string): readonly string[] => text.trim().split(/\s+/);

/** The functions every tested server has that compute from their arguments, their rows or the session, and nothing else. */
const READS = words(`
  abs acos apercentile ascii asin atan avg bottom cast ceil char char_length client_version cols concat concat_ws
  corr cos count crc32 csum current_user database date dayofweek degrees derivative diff elapsed exp find_in_set
  first floor greatest group_concat histogram hyperloglog interp irate last last_row least leastsquares length
  like_in_set ln log lower ltrim mavg max md5 min mod mode now percentile pi position pow radians regexp_in_set
  repeat replace round rtrim sample server_status server_version sign sin spread sqrt st_astext st_contains
  st_containsproperly st_covers st_equals st_geomfromtext st_intersects st_makepoint st_touches statecount
  stateduration std stddev stddev_pop stddev_samp substr substring substring_index sum tail tan tbname timediff
  timetruncate timezone to_base64 to_char to_iso8601 to_json to_timestamp to_unixtimestamp today top trim trunc
  truncate twa unique upper user var_pop var_samp variance week weekday weekofyear`);

/**
 * The words of the grammar a parenthesis may stand behind without a call, which every tested server lets no function be
 * named as. A word that stands there in a form of its own is held to it in `read-only.ts`.
 */
const GRAMMAR_WORDS = words(`
  SELECT DISTINCT FROM IN ON AND OR NOT WHERE HAVING BY UNION ALL EXISTS JOIN WHEN THEN ELSE CASE BETWEEN LIKE AS
  INTERVAL SLIDING SESSION STATE_WINDOW EVENT_WINDOW COUNT_WINDOW FILL RANGE EVERY IF COALESCE NVL NVL2 IFNULL NULLIF
  ISNULL ISNOTNULL CAST VARCHAR BINARY NCHAR VARBINARY GEOMETRY DECIMAL WINDOW_OFFSET JLIMIT TRUE_FOR START END WITH
  TAGS MATCH NMATCH REGEXP CONTAINS LEADING TRAILING BOTH TABLE`);

interface Names {
  readonly reads: ReadonlySet<string>;
  readonly grammar: ReadonlySet<string>;
}

/** What the servers from `since` on have beside those before them, the oldest first. */
const ADDED: readonly {
  readonly since: string;
  readonly reads: readonly string[];
  readonly grammar: readonly string[];
}[] = [
  {
    since: "3.4.0.0",
    reads: words(`
      aes_decrypt aes_encrypt from_base64 lag mask_full mask_none mask_partial sha sha1 sha2 sm4_decrypt sm4_encrypt`),
    grammar: [],
  },
  {
    since: "3.4.3.9",
    reads: words(`
      bit_changes bit_duration cume_dist dense_rank fill_forward first_day_of_week first_value last_value lead
      nth_value percent_rank rank regexp_extract row_number sleep twavg_linear twavg_locf twsum_linear twsum_locf
      twvar_linear twvar_locf value_changes`),
    grammar: [],
  },
  {
    since: "3.4.4.2",
    reads: words(`
      bit_count curdate current_date current_time current_timestamp curtime date_format datediff day dayname
      dayofmonth dayofyear extract fill_next from_days from_unixtime hour microsecond minute month monthname quarter
      second str_to_date strcmp to_days to_seconds unix_timestamp year yearweek`),
    grammar: ["EXTEND", "ZEROTH_STATE", "SURROUND", "EXTERNAL_WINDOW", "WINDOW_TIME"],
  },
];

/** Whether `version` is `since` or later; a version nobody knows is none of them. */
function isFrom(version: string | undefined, since: string): boolean {
  if (version === undefined) return false;
  const [has, needs] = [version, since].map((text) => text.split(".").map(Number)) as [number[], number[]];
  const at = needs.findIndex((part, index) => part !== (has[index] ?? 0));
  return at === -1 || (has[at] ?? 0) > needs[at]!;
}

/** The names a server of `version` has for itself. */
export function namesOf(version: string | undefined): Names {
  const added = ADDED.filter(({ since }) => isFrom(version, since));
  return {
    reads: new Set([...READS, ...added.flatMap(({ reads }) => reads)]),
    grammar: new Set([...GRAMMAR_WORDS, ...added.flatMap(({ grammar }) => grammar)]),
  };
}
