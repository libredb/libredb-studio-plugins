/**
 * The mark of a run: white space behind its statement, new for each one, by which the server's list of running
 * statements tells which is meant. Neither model reads it, and the list shows a text as it was sent.
 */
import { randomBytes } from "node:crypto";

const LENGTH = 40;
const MARK = new RegExp(`[ \\t]{${LENGTH}}`, "g");
/** The white space of the editor's grammar. Any other sign, such as a wide space, can end a name of the tree model. */
const WHITE = new Set(" \t\n\r\f\v");

export function newMark(): string {
  return Array.from(randomBytes(LENGTH), (byte) => (byte & 1 ? "\t" : " ")).join("");
}

/** `statement` with its mark in the place of its own trailing white space. */
export function marked(statement: string, mark: string): string {
  let end = statement.length;
  while (end > 0 && WHITE.has(statement[end - 1]!)) end -= 1;
  return `${statement.slice(0, end)}${mark}`;
}

/** A text of the server's without the marks of the statements it repeats. */
export function withoutMarks(text: string): string {
  return text.replaceAll(MARK, "");
}

/** `statement` without the mark of a run, whoever runs it. */
export function withoutMark(statement: string): string {
  return statement.trimEnd();
}
