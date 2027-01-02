/**
 * The refresh behind an edit of a cell. Studio's grid reads its query again as soon as its UPDATE is answered, and the
 * server shows a change to other statements only after the next refresh of the table, so the grid would show the old
 * value and call it up to date.
 *
 * Only a text of the grid's own form is taken, whole: there the name of the table stands as a name alone, which means
 * the same table behind REFRESH TABLE. Any other text may change many rows, and no refresh is sent behind it.
 */
const NAME = `(?:"(?:[^"]|"")+"|[A-Za-z_]\\w*)`;
const TABLE = `${NAME}(?:\\.${NAME}){0,2}`;
const COLUMN = `"[^"]*(?:""[^"]*)*"`;
const TEXT = `'[^']*(?:''[^']*)*'`;
const KEY = `(?:${TEXT}|-?\\d+(?:\\.\\d+)?(?:e[+-]?\\d+)?)`;
const SET = `${COLUMN} = (?:NULL|${TEXT})`;
const EDIT = new RegExp(`^UPDATE (${TABLE}) SET ${SET}(?:, ${SET})* WHERE ${COLUMN} = ${KEY}$`);

/** The statement that shows what the edit `text` changed, or undefined for a text that is no edit of a cell. */
export function refreshBehind(text: string): string | undefined {
  const table = EDIT.exec(text)?.[1];
  return table === undefined ? undefined : `REFRESH TABLE ${table}`;
}
