/** The answers AWS's documents print, as the test's own server sends them. */
import documented from "../fixtures/documented.json" with { type: "json" };
import type { Reply } from "./fake-redshift";

type Documented = typeof documented;
type Table = {
  [Name in keyof Documented]: Documented[Name] extends { rows: unknown } ? Name : never;
}[keyof Documented];
type Text = Exclude<keyof Documented, Table>;

export function tableOf(name: Table): Reply {
  const { columns, rows } = documented[name];
  return { columns: columns.map((column) => [column]), rows, tag: "SHOW" };
}

/** A statement the server wrote, one line of it in each row where `isInLines`. */
export function textOf(name: Text, isInLines = false): Reply {
  const { text } = documented[name];
  return { columns: [["Show DDL"]], rows: (isInLines ? text.split("\n") : [text]).map((line) => [line]), tag: "SHOW" };
}

export const documentedText = (name: Text): string => documented[name].text;
