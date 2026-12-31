/** Names of the server's as a statement holds them, and the Java classes it answers a type with. */
import { refusedBeforeSend } from "./errors";

/** The longest name of a cache or a table a tree could hold. */
const MAX_NAME = 1_000;

/** Whether an object of this name can be asked for: a name with a line break or another control character cannot. */
export function isName(name: unknown): name is string {
  return typeof name === "string" && name !== "" && name.length <= MAX_NAME && !/\p{Cc}/u.test(name);
}

function checked(name: string): string {
  if (isName(name)) return name;
  throw refusedBeforeSend(
    `A name has 1 to ${MAX_NAME.toLocaleString("en-US")} characters and no control character. Nothing was sent.`,
  );
}

/** A name in double quotes, a quote in it doubled. */
export function quotedName(name: string): string {
  return `"${checked(name).replaceAll('"', '""')}"`;
}

/** A name as a value, a quote in it doubled. */
export function nameValue(name: string): string {
  return `'${checked(name).replaceAll("'", "''")}'`;
}

/** The number Java has for a text, by which the server names a class. */
export function classHash(name: string): number {
  let hash = 0;
  for (const letter of name) hash = (Math.imul(hash, 31) + letter.charCodeAt(0)) | 0;
  return hash;
}

/** The type of SQL each Java class of a column stands for; those without a point are of the server's own views. */
const CLASS_WORDS: ReadonlyMap<string, string> = new Map([
  ["java.lang.Boolean", "BOOLEAN"],
  ["java.lang.Byte", "TINYINT"],
  ["java.lang.Short", "SMALLINT"],
  ["java.lang.Integer", "INT"],
  ["java.lang.Long", "BIGINT"],
  ["java.lang.Float", "REAL"],
  ["java.lang.Double", "DOUBLE"],
  ["java.math.BigDecimal", "DECIMAL"],
  ["java.lang.String", "VARCHAR"],
  ["java.sql.Date", "DATE"],
  ["java.sql.Time", "TIME"],
  ["java.sql.Timestamp", "TIMESTAMP"],
  ["java.util.UUID", "UUID"],
  ["[B", "VARBINARY"],
  ["java.lang.Object", "OTHER"],
  ["boolean", "BOOLEAN"],
  ["byte", "TINYINT"],
  ["short", "SMALLINT"],
  ["int", "INT"],
  ["long", "BIGINT"],
  ["float", "REAL"],
  ["double", "DOUBLE"],
]);
const BY_HASH: ReadonlyMap<number, string> = new Map([...CLASS_WORDS.keys()].map((name) => [classHash(name), name]));

/** The name of a Java class by its number. */
export function classWord(hash: number): string {
  return BY_HASH.get(hash) ?? `<Java class ${hash}>`;
}

/** The SQL type of a column whose class has this name; a class of a user's own is OTHER, as the server names it. */
export function sqlWord(className: string): string {
  return CLASS_WORDS.get(className) ?? "OTHER";
}
