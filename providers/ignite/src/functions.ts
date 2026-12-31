/**
 * The names a bracket may stand behind on a read-only connection. A name of no list is refused, one the server gets in a
 * later version and one a cache brings among them.
 *
 * A server lets a cache bring a function under a name it has no use for itself. So a name of one engine counts only
 * where that engine reads the statement, one of a later version only where the connected server states that version, and
 * a word of the grammar only in its place, which `read-only.ts` knows.
 */
export type Engine = "h2" | "calcite";

const words = (text: string): readonly string[] => text.trim().split(/\s+/);

/** The functions of the H2 engine, and of both, that compute from their arguments and their rows, and nothing else. */
const READS = words(`
  ABS ACOS ADD_MONTHS ARRAY_AGG ARRAY_GET ARRAY_LENGTH ASCII ASIN ATAN ATAN2 AVG BITAND BITGET BITOR BITXOR BIT_AND
  BIT_LENGTH BIT_OR BOOL_AND BOOL_OR CASEWHEN CAST CEIL CEILING CHAR CHARACTER_LENGTH CHARINDEX CHAR_LENGTH CHR
  COALESCE CONCAT CONCAT_WS CONVERT COS COSH COT COUNT CURDATE CURRENT_DATE CURRENT_TIME CURRENT_TIMESTAMP CURTIME
  DATEADD DATEDIFF DATE_TRUNC DAY DAYNAME DAYOFMONTH DAYOFWEEK DAYOFYEAR DAY_OF_MONTH DAY_OF_WEEK DAY_OF_YEAR DECODE
  DEGREES DIFFERENCE EVERY EXP EXTRACT FLOOR FORMATDATETIME GETDATE GREATEST GROUP_CONCAT HEXTORAW HOUR IFNULL INSTR
  ISNULL ISO_DAY_OF_WEEK ISO_WEEK ISO_YEAR LCASE LEAST LEFT LENGTH LN LOCATE LOG LOG10 LOWER LPAD LTRIM MAX MEDIAN MIN
  MINUTE MOD MONTH MONTHNAME NOW NULLIF NVL NVL2 OCTET_LENGTH ORA_HASH PARSEDATETIME PI POSITION POWER QUARTER RADIANS
  RAND RANDOM RANDOM_UUID RAWTOHEX REGEXP_LIKE REGEXP_REPLACE REPEAT REPLACE RIGHT ROUND RPAD RTRIM SECOND SIGN SIN
  SINH SOME SOUNDEX SPACE SQRT STDDEV_POP STDDEV_SAMP STRINGDECODE STRINGENCODE STRINGTOUTF8 STRING_AGG SUBSTR
  SUBSTRING SUM SYSDATE SYSTIMESTAMP TAN TANH TIMESTAMPADD TIMESTAMPDIFF TODAY TO_CHAR TO_DATE TO_TIMESTAMP TRANSLATE
  TRIM TRUNC TRUNCATE UCASE UPPER UTF8TOSTRING UUID VAR_POP VAR_SAMP WEEK YEAR`);

/** Those the H2 engine of GridGain lacks: a cache there can bring a function under such a name. */
const NOT_IN_GRIDGAIN = new Set(["CHARINDEX", "GETDATE"]);

/** Those the Calcite engine alone has. */
const CALCITE = words(`
  ANY_VALUE ARRAY_CONCAT_AGG CARDINALITY CBRT DATE DATETIME DATE_FROM_UNIX_DATE FROM_BASE64 INITCAP JSON_ARRAY
  JSON_DEPTH JSON_EXISTS JSON_KEYS JSON_LENGTH JSON_OBJECT JSON_PRETTY JSON_QUERY JSON_REMOVE JSON_STORAGE_SIZE
  JSON_TYPE JSON_VALUE LAST_DAY LISTAGG LOCALTIME LOCALTIMESTAMP MD5 OVERLAY RAND_INTEGER REVERSE SHA1 STRCMP TIME
  TIMESTAMP_MICROS TIMESTAMP_MILLIS TIMESTAMP_SECONDS TO_BASE64 TYPEOF UNIX_DATE UNIX_MICROS UNIX_MILLIS UNIX_SECONDS`);

/** Those neither engine of 2.16.0 has, and the Calcite engine has since. */
const SINCE_2_18 = words("ACOSH ASINH ATANH BIT_XOR COTH CSC CSCH SEC SECH");

/** The words of the grammar no function can be called by, on either engine. */
export const GRAMMAR: ReadonlySet<string> = new Set(
  words(`
  SELECT DISTINCT ALL FROM ON NOT WHERE HAVING UNION EXCEPT MINUS INTERSECT EXISTS JOIN CASE LIKE VALUES GROUP TABLE
  LIMIT OFFSET WITH`),
);

/** Those that are no call where one engine reads them, and a free name to the other. */
const CALCITE_GRAMMAR = words("ROW INTERVAL");

const NAMES: ReadonlySet<string> = new Set(READS);
const NAMES_ELSEWHERE: ReadonlySet<string> = new Set(READS.filter((name) => !NOT_IN_GRIDGAIN.has(name)));
const CALCITE_NAMES: ReadonlySet<string> = new Set([...READS, ...CALCITE, ...CALCITE_GRAMMAR]);
const CALCITE_NAMES_SINCE_2_18: ReadonlySet<string> = new Set([...CALCITE_NAMES, ...SINCE_2_18]);

/** Whether a server of `version` is Apache Ignite 2. GridGain, which is built on it, counts from 8. */
export function isIgnite(version: string | undefined): boolean {
  return version?.startsWith("2.") === true;
}

/** What a server of `version` is called. */
export function productOf(version: string | undefined): string {
  return version?.startsWith("8.") === true ? "GridGain" : "Apache Ignite";
}

/**
 * The names a server of `version` has for itself where `engine` reads the statement; of a version or an engine nobody
 * knows, those every tested one has.
 */
export function namesOf(version: string | undefined, engine: Engine | undefined): ReadonlySet<string> {
  if (!isIgnite(version)) return NAMES_ELSEWHERE;
  if (engine !== "calcite") return NAMES;
  const [, minor = 0] = (version ?? "").split(".").map(Number);
  return minor >= 18 ? CALCITE_NAMES_SINCE_2_18 : CALCITE_NAMES;
}

const HINTED = /^[\s(]*(?:EXPLAIN\s+PLAN\s+FOR\s+)?SELECT\s*\/\*\+\s*QUERY_ENGINE\('(h2|calcite)'\)\s*\*\//i;

/**
 * The engine that reads `sql` on a server of `version`: the one its hint names, else the node's `own`; undefined where a
 * hint is not so plain.
 */
export function engineOf(sql: string, own: Engine | undefined, version: string | undefined): Engine | undefined {
  // GridGain passes over the hint and reads every statement with its own engine.
  if (!isIgnite(version)) return undefined;
  const named = sql.match(/QUERY_ENGINE/gi)?.length ?? 0;
  if (named === 0) return own;
  return named === 1 ? (HINTED.exec(sql)?.[1]?.toLowerCase() as Engine | undefined) : undefined;
}
