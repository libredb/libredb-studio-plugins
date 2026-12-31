/** A name of the server's as a statement holds it, and the bounds of one. */
import { refusedBeforeSend } from "./errors";

const MAX_NAME = 128;

/** Whether the server could have an object of this name, as it is stored. */
export function isName(name: unknown): name is string {
  return typeof name === "string" && name !== "" && [...name].length <= MAX_NAME && !name.includes("\0");
}

/** A name as a quoted identifier. */
export function quotedName(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

/** A name as a value, a quote in it doubled. */
export function nameValue(name: string): string {
  if (!isName(name)) {
    throw refusedBeforeSend(`A name has 1 to ${MAX_NAME} characters and holds no NUL. Nothing was sent.`);
  }
  return `'${name.replaceAll("'", "''")}'`;
}
