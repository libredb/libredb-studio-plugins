/**
 * Takes the values of a row out of the errors that quote them. Such an error names its column too, which stays, since
 * the column says what to correct and the value may be one nobody meant to show.
 */

/** One column whose value failed, where nothing in the value could be the end of it. */
const FIELD = /^(Field '[^']*') \(value '[^']*'\)( failed[^']*)$/;
const VALUE = " (value '";
const VALUE_ENDS = "') failed";

function withoutInvalid(text: string): string {
  const fields = text.split("\r\n").map((line) => FIELD.exec(line));
  if (fields.every((field) => field !== null)) return fields.map(([, name, end]) => `${name}${end}`).join("\r\n");
  // A quote inside a value is not marked as one, so all from the first value to the end of the last goes.
  const [start, end] = [text.indexOf(VALUE), text.lastIndexOf(VALUE_ENDS)];
  if (start === -1) return text;
  return `${text.slice(0, start)}${end > start ? text.slice(end + "')".length) : ""}`;
}

const COLUMNS = "Field(s) ";
/** The name of a column, its value as a number or a text whose quotes are doubled, and what stands behind it. */
const COLUMN = /([^=",;]+)=(?:"[^"]*(?:""[^"]*)*"|[-+.\dE]*)(,|; failed|$)/y;
const COLUMNS_END = "; failed";

function withoutRepeated(text: string): string {
  const start = text.indexOf(COLUMNS) + COLUMNS.length;
  const sign = text.indexOf("=", start);
  if (start < COLUMNS.length || sign === -1) return text;
  const names: string[] = [];
  COLUMN.lastIndex = start;
  for (let column = COLUMN.exec(text); column !== null; column = COLUMN.exec(text)) {
    const [whole, name = "", behind = ""] = column;
    names.push(name);
    if (behind !== ",") {
      return `${text.slice(0, start)}${names.join(", ")}${text.slice(column.index + whole.length - behind.length)}`;
    }
  }
  // Not in the form above, so all behind the first name goes.
  const end = text.lastIndexOf(COLUMNS_END);
  return `${text.slice(0, sign)}${end > sign ? text.slice(end) : ""}`;
}

/** The name of what holds a table's rows, in front of the place of one of them. */
const PLACE = /\^[%A-Za-z][\w.]*\(/;

/** The place of a row is its key where the table is kept by one. */
function withoutPlace(text: string): string {
  const place = PLACE.exec(text);
  if (place === null) return text;
  const [start, end] = [place.index + place[0].length - 1, text.lastIndexOf(")")];
  return `${text.slice(0, start)}${end > start ? text.slice(end + 1) : ""}`;
}

/**
 * The numbers of the errors that quote a value: one its column does not take, one a unique column has already, and the
 * place of a row that could not be written.
 */
const QUOTING: ReadonlyMap<number, (text: string) => string> = new Map([
  [-104, withoutInvalid],
  [-105, withoutInvalid],
  [-119, withoutRepeated],
  [-120, withoutRepeated],
  [-415, withoutPlace],
]);

/** The words behind `SQLCODE` of an error without the values they quote. */
export function withoutRowValues(sqlcode: number | undefined, words: string): string {
  return (sqlcode === undefined ? undefined : QUOTING.get(sqlcode))?.(words) ?? words;
}
