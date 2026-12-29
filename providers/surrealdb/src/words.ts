/** The words of SurrealQL as the check of a read-only connection knows them, in upper case. */

const words = (text: string): readonly string[] => text.trim().split(/\s+/);

/** The words that begin or carry a statement that is no read. */
export const EFFECT_WORDS: ReadonlySet<string> = new Set(
  words(`
ACCESS ALTER BEGIN CANCEL COMMIT CREATE DEFINE DELETE FUNCTION INSERT KILL LIVE OPTION REBUILD RELATE REMOVE SLEEP
UPDATE UPSERT USE
`),
);

/** The words of a read that begin something, or are a value or the kind of a thing, so none stands behind a value. */
const BEGINNING = words(`
BREAK BY CHANGES CONTINUE DATABASE DB DISTINCT FALSE FOR IF INDEX INFO JSON LET NAMESPACE NONE NS NULL NUMERIC ONLY RAND
RETURN ROOT SELECT SHOW TABLE TB TEXT THROW TRUE USER VALUE
`);

/** The words of a read that may stand behind a value. */
export const BEHIND_WORDS: ReadonlySet<string> = new Set(
  words(`
ALL ALLINSIDE ANALYZE AND ANYINSIDE AS ASC ASCENDING AT COLLATE CONTAINS CONTAINSALL CONTAINSANY CONTAINSNONE CONTAINSNOT
DESC DESCENDING ELSE END EXPLAIN FETCH FROM FULL GROUP IN INSIDE INTERSECTS IS KNN LIMIT MATCHES NOINDEX NONEINSIDE NOT
NOTINSIDE OMIT ON OR ORDER OUTSIDE PARALLEL SINCE SPLIT START STRUCTURE TEMPFILES THEN TIMEOUT VERSION WHERE WITH
`),
);

/** Every word a read is made of. */
export const READING_WORDS: ReadonlySet<string> = new Set([...BEGINNING, ...BEHIND_WORDS]);

/** The words that are a value to the server, so that a name written like one stands in backticks. */
const VALUE_WORDS = ["NONE", "NULL", "TRUE", "FALSE", "NAN", "INFINITY"];

/** Whether `word`, in upper case, is one a name is not written like without its backticks. */
export function isWord(word: string): boolean {
  return EFFECT_WORDS.has(word) || READING_WORDS.has(word) || VALUE_WORDS.includes(word);
}
