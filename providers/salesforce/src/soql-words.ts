/**
 * SOQL's words, as the reference of version 67.0 lists them. The gate reads the functions and the words before a
 * bracket; the manifest states the same functions, keywords and date words for the editor, held equal by a test.
 */

/** Every function a query may call. Another name before a bracket is refused, so a call nobody read about is not sent. */
export const FUNCTIONS: readonly string[] = Object.freeze([
  "AVG",
  "CALENDAR_MONTH",
  "CALENDAR_QUARTER",
  "CALENDAR_YEAR",
  "convertCurrency",
  "convertTimezone",
  "COUNT",
  "COUNT_DISTINCT",
  "DAY_IN_MONTH",
  "DAY_IN_WEEK",
  "DAY_IN_YEAR",
  "DAY_ONLY",
  "DISTANCE",
  "FIELDS",
  "FISCAL_MONTH",
  "FISCAL_QUARTER",
  "FISCAL_YEAR",
  "FORMAT",
  "GEOLOCATION",
  "GROUPING",
  "HOUR_IN_DAY",
  "MAX",
  "MIN",
  "SUM",
  "toLabel",
  "WEEK_IN_MONTH",
  "WEEK_IN_YEAR",
]);

/** The words a bracket may stand behind that call nothing. */
export const BRACKET_WORDS: readonly string[] = Object.freeze([
  "ABOVE",
  "ABOVE_OR_BELOW",
  "AND",
  "AT",
  "BELOW",
  "BY",
  "CUBE",
  "EXCLUDES",
  "HAVING",
  "IN",
  "INCLUDES",
  "LIKE",
  "NOT",
  "OR",
  "RECORDVISIBILITYCONTEXT",
  "ROLLUP",
  "SELECT",
  "WHERE",
]);

export const KEYWORDS: readonly string[] = Object.freeze(
  [
    ...BRACKET_WORDS,
    ..."ALL ASC CATEGORY CUSTOM DATA DESC ELSE END FALSE FIRST FROM GROUP LAST LIMIT NULL NULLS OFFSET ORDER".split(
      " ",
    ),
    ..."SCOPE SECURITY_ENFORCED STANDARD SYSTEM_MODE THEN TRUE TYPEOF USER_MODE USING WHEN WITH".split(" "),
  ].sort(),
);

/** The dates SOQL has a word for. The ones that end in a number behind a colon are written with it. */
export const DATE_WORDS: readonly string[] = Object.freeze(
  [
    "TODAY",
    "TOMORROW",
    "YESTERDAY",
    "LAST_90_DAYS",
    "NEXT_90_DAYS",
    ...["LAST", "NEXT", "THIS"].flatMap((when) =>
      ["FISCAL_QUARTER", "FISCAL_YEAR", "MONTH", "QUARTER", "WEEK", "YEAR"].map((unit) => `${when}_${unit}`),
    ),
    ...["DAYS", "FISCAL_QUARTERS", "FISCAL_YEARS", "MONTHS", "QUARTERS", "WEEKS", "YEARS"].flatMap((unit) => [
      `LAST_N_${unit}`,
      `NEXT_N_${unit}`,
      `N_${unit}_AGO`,
    ]),
  ].sort(),
);
