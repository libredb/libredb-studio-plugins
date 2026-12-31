/**
 * The functions a read-only connection calls: those the server itself lists that compute from their arguments and the
 * rows they are given, and nothing else. A name that is not here is refused, one of a later version, one a user
 * installed and one that asks another service or reads a file among them.
 *
 * A server lets a user install a function under any name it has no use for itself, so a name of a later version counts
 * only where the connected server states that version.
 */
import type { Dialect } from "./connection-options";

const words = (text: string): readonly string[] => text.trim().split(/\s+/);

/** The version from which on the names of `later` are the server's own. */
const LATER_FROM = [2, 0, 12] as const;

const READS: Readonly<Record<Dialect, { readonly always: readonly string[]; readonly later: readonly string[] }>> = {
  tree: {
    always: words(`
      ABS ACOS ASIN ATAN AVG BOTTOM_K CAST CEIL CHANGE_POINTS CONCAT CONST COS COSH COUNT COUNT_IF COUNT_TIME DEGREES
      DERIVATIVE DIFF DIFFERENCE E ENDSWITH EQUAL_SIZE_BUCKET_AGG_SAMPLE EQUAL_SIZE_BUCKET_M4_SAMPLE
      EQUAL_SIZE_BUCKET_OUTLIER_SAMPLE EQUAL_SIZE_BUCKET_RANDOM_SAMPLE EXP EXTREME FIRST_VALUE FLOOR IN_RANGE
      LAST_VALUE LENGTH LN LOCATE LOG10 LOWER M4 MASTER_REPAIR MAX_BY MAX_TIME MAX_VALUE MIN_BY MIN_TIME MIN_VALUE MODE
      NON_NEGATIVE_DERIVATIVE NON_NEGATIVE_DIFFERENCE NON_ZERO_COUNT NON_ZERO_DURATION ON_OFF PI RADIANS REPLACE ROUND
      SIGN SIN SINH SQRT STARTSWITH STDDEV STDDEV_POP STDDEV_SAMP STRCMP STRING_CONTAINS STRING_MATCHES SUBSTRING SUM
      TAN TANH TIME_DIFFERENCE TIME_DURATION TOP_K TRIM UPPER VARIANCE VAR_POP VAR_SAMP ZERO_COUNT ZERO_DURATION`),
    later: words("CORR COVAR_POP COVAR_SAMP KURTOSIS REGR_INTERCEPT REGR_SLOPE SKEWNESS"),
  },
  table: {
    always: words(`
      ABS ACOS ASIN ATAN AVG CAST CEIL COALESCE CONCAT COS COSH COUNT COUNT_IF DATE_BIN DEGREES DIFF E ENDS_WITH EXP
      EXTREME FIRST FIRST_BY FLOOR FORMAT IF LAST LAST_BY LENGTH LN LOG10 LOWER LTRIM MAX MAX_BY MIN MIN_BY MODE NULLIF
      PI RADIANS REGEXP_LIKE REPLACE ROUND RTRIM SIGN SIN SINH SQRT STARTS_WITH STDDEV STDDEV_POP STDDEV_SAMP STRCMP
      STRPOS SUBSTRING SUM TAN TANH TRIM UPPER VARIANCE VAR_POP VAR_SAMP`),
    later: words(`
      APPROX_COUNT_DISTINCT APPROX_MOST_FREQUENT APPROX_PERCENTILE BITWISE_AND BITWISE_LEFT_SHIFT BITWISE_NOT BITWISE_OR
      BITWISE_RIGHT_SHIFT BITWISE_RIGHT_SHIFT_ARITHMETIC BITWISE_XOR BIT_COUNT CAPACITY CORR COUNT_ALL COVAR_POP
      COVAR_SAMP CRC32 CUME_DIST CUMULATE DELTA DENSE_RANK FFT FIRST_VALUE FROM_BASE32 FROM_BASE64 FROM_BASE64URL
      FROM_BIG_ENDIAN_32 FROM_BIG_ENDIAN_64 FROM_HEX FROM_IEEE754_32 FROM_IEEE754_64 FROM_LITTLE_ENDIAN_32
      FROM_LITTLE_ENDIAN_64 GREATEST HIGHPASS HMAC_MD5 HMAC_SHA1 HMAC_SHA256 HMAC_SHA512 HOP INCREASE IRATE KURTOSIS LAG
      LAST_VALUE LEAD LEAST LOWPASS LPAD M4 MD5 MURMUR3 NTH_VALUE NTILE PATTERN_MATCH PERCENTILE PERCENT_RANK RANK RATE
      REGR_INTERCEPT REGR_SLOPE REVERSE ROW_NUMBER RPAD SESSION SHA1 SHA256 SHA512 SKEWNESS SPOOKY_HASH_V2_32
      SPOOKY_HASH_V2_64 TO_BASE32 TO_BASE64 TO_BASE64URL TO_BIG_ENDIAN_32 TO_BIG_ENDIAN_64 TO_HEX TO_IEEE754_32
      TO_IEEE754_64 TO_LITTLE_ENDIAN_32 TO_LITTLE_ENDIAN_64 TUMBLE VARIATION XCORR XXHASH64`),
  },
};

/** Whether a version such as "2.0.12" is the one of `LATER_FROM` or a later one. */
export function isLater(version: string | undefined): boolean {
  const numbers = (version ?? "").split(".").map(Number);
  for (const [at, least] of LATER_FROM.entries()) {
    const number = numbers[at] ?? 0;
    if (number !== least) return number > least;
  }
  return true;
}

/** The names, in capitals, that a server of `version` computes itself. */
export function readsOf(dialect: Dialect, version: string | undefined): ReadonlySet<string> {
  const { always, later } = READS[dialect];
  return new Set(isLater(version) ? [...always, ...later] : always);
}
