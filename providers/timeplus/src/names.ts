/** The names of databases, streams and functions, as they go into a statement. The server takes any text for one. */
import { refusedBeforeSend } from "./errors";

const MAX_NAME = 255;
const NOT_A_PATH = "This is not the path of an object of the tree. Nothing was sent.";

/** Whether anything can have this name. */
export const isName = (name: string): boolean =>
  name.length > 0 && name.length <= MAX_NAME && !name.includes("\0") && name.isWellFormed();

/** `name` as a text of a statement. */
export const asText = (name: string): string => `'${name.replaceAll(/['\\]/g, "\\$&")}'`;
/** `name` where a statement names an object. */
export const asIdentifier = (name: string): string => `"${name.replaceAll(/["\\]/g, "\\$&")}"`;

/** The database a container of the tree is. */
export function databaseOf(container: readonly string[]): string {
  const [database = ""] = container;
  if (container.length !== 1 || !isName(database)) throw refusedBeforeSend(NOT_A_PATH);
  return database;
}

/** The database and the name an object's path holds. */
export function objectOf(path: readonly string[]): { readonly database: string; readonly name: string } {
  const [database = "", name = ""] = path;
  if (path.length !== 2 || !isName(database) || !isName(name)) throw refusedBeforeSend(NOT_A_PATH);
  return { database, name };
}
