/** A name of the server's as a statement holds it, and the bounds of one. */
import { refusedBeforeSend } from "./errors";

/** The longest name the server gives, that of a table. */
const MAX_NAME = 192;

/** Whether the server could have an object of this name. */
export function isName(name: unknown): name is string {
  return typeof name === "string" && name !== "" && name.length <= MAX_NAME && !name.includes("\0");
}

function checked(name: string): string {
  if (!isName(name)) throw refusedBeforeSend(`A name has 1 to ${MAX_NAME} characters and no NUL. Nothing was sent.`);
  return name;
}

/** A name in backticks, a backtick in it doubled. */
export function quotedName(name: string): string {
  return `\`${checked(name).replaceAll("`", "``")}\``;
}

/** A name as a value, a backslash and a quote in it each behind a backslash. */
export function nameValue(name: string): string {
  return `'${checked(name).replace(/[\\']/g, "\\$&")}'`;
}
