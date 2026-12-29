/**
 * The console's two writes, `put` and `delete`, made through the lens that owns the key.
 *
 * The catalog says whose a key is: `users:1` belongs to the table or the collection `users`, if there is one. Its rows
 * have rules (a schema, unique indexes) and second copies (the indexes), and only the library's own lens keeps them:
 * the key-value lens writes past all of it, and the next lookup of the application through such an index throws
 * `STALE_INDEX`. So the key-value lens writes what the catalog does not name, and what no lens can write.
 */
import {
  type CatalogEntry,
  catalog,
  type Database,
  type Doc,
  doc,
  isReservedKey,
  type Kv,
  LibreDbError,
  type Row,
  table,
  type WriteResult,
} from "@libredb/libredb";
import { parseChangesNumber } from "@libredb/provider-sdk/values";
import { LibreDBQueryError } from "./errors";

/** What a write to LibreDB's own keys is refused with. */
const LIBREDB_RESERVED_KEY =
  "This key is LibreDB's own: its catalog and its indexes are written by the library alone, together with the rows they describe.";

/** `key` as a command line names it: quoted where the console would end the key at a space or take a quote away. */
function typed(key: string): string {
  return /[\s'"]/.test(key) ? `'${key.replaceAll("'", `'"'"'`)}'` : key;
}

function isJson(text: string): boolean {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

/** The rows of one table or collection, as the lens that owns them writes them. */
interface Owner {
  put(text: string): WriteResult;
  delete(): WriteResult;
}

/** The JSON object `text` holds, or the refusal of a value no table and no collection can hold. */
function objectOf(key: string, what: string, text: string): Row {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    value = undefined;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new LibreDBQueryError(
      `${what}, so the value of ${key} must be a JSON object. Write it in single quotes, which keep the double quotes in it: put ${typed(key)} '{"name":"value"}'`,
    );
  }
  // The lens stores what JSON.parse made of the text, so a number it cannot hold would be stored as another one.
  if (parseChangesNumber(text)) {
    throw new LibreDBQueryError(
      `The value of ${key} holds a number with more digits than a JavaScript number keeps, so LibreDB would store another number. Write it with fewer digits, or as a string where the schema allows one.`,
    );
  }
  return value as Row;
}

/** The lens `key` is written through, or undefined for a key that is no row of a table or a collection. */
function ownerOf(db: Database, key: string): Owner | undefined {
  const colon = key.indexOf(":");
  if (colon < 0) return undefined;
  const name = key.slice(0, colon);
  const id = key.slice(colon + 1);
  const entry: CatalogEntry | undefined = catalog(db).get(name);
  if (entry?.kind === "document") {
    const rows = doc(db, name);
    return {
      put: (text) => rows.put(id, objectOf(key, `${name} is a collection`, text) as Doc),
      delete: () => rows.delete(id),
    };
  }
  if (entry?.kind === "relational" && entry.schema !== undefined) {
    const { primaryKey } = entry.schema;
    const rows = table(db, name, entry.schema);
    return {
      put(text) {
        const row = objectOf(key, `${name} is a table`, text);
        const named = row[primaryKey];
        // The lens takes the key from the row, so another one here would write another row than the one typed.
        if (typeof named === "string" && named !== id) {
          throw new LibreDBQueryError(
            `The key ${key} and the primary key of the row, ${JSON.stringify(primaryKey)}: ${JSON.stringify(named)}, name two rows. Write the same in both.`,
          );
        }
        return rows.insert(row);
      },
      delete: () => rows.delete(id),
    };
  }
  return undefined;
}

/**
 * The refusal of a `put` for which the lens met a stored value that is no JSON. To move the index entries of `key` it
 * reads what `key` holds, and to check a unique index every row beside it, so the refusal names the one that is broken:
 * `key` itself may be a good document, which nobody should delete.
 */
function unreadable(store: Kv, key: string): LibreDBQueryError {
  const stored = store.get(key);
  if (stored !== undefined && !isJson(stored)) {
    return new LibreDBQueryError(
      `What ${key} holds now is no JSON, so the index entries of it are not known. Delete the key first: delete ${typed(key)}`,
    );
  }
  const name = key.slice(0, key.indexOf(":"));
  const broken = [...store.prefix(`${name}:`)].filter(({ value }) => !isJson(value)).map((row) => row.key)[0];
  const at = typed(broken);
  return new LibreDBQueryError(
    `What ${broken} holds is no JSON, so the unique indexes of ${name} cannot be checked, and nothing was written. Read it with get ${at}, and delete it if it is not needed: delete ${at}`,
  );
}

/** `put <key> <text>`. */
export function writeKey(db: Database, store: Kv, key: string, text: string): WriteResult {
  if (isReservedKey(key)) throw new LibreDBQueryError(LIBREDB_RESERVED_KEY);
  const owner = ownerOf(db, key);
  if (owner === undefined) return store.set(key, text);
  try {
    return owner.put(text);
  } catch (error) {
    if (error instanceof LibreDbError || error instanceof LibreDBQueryError) throw error;
    if (error instanceof SyntaxError) throw unreadable(store, key);
    // What a table refuses a row for is a plain Error: a column too many, one missing, one of another type.
    throw new LibreDBQueryError(error instanceof Error ? error.message : String(error));
  }
}

/** `delete <key>`. */
export function deleteKey(db: Database, store: Kv, key: string): WriteResult {
  if (isReservedKey(key)) throw new LibreDBQueryError(LIBREDB_RESERVED_KEY);
  try {
    return ownerOf(db, key)?.delete() ?? store.delete(key);
  } catch (error) {
    // A value that is no JSON was not written by the lens, which cannot take it out either.
    if (error instanceof SyntaxError) return store.delete(key);
    throw error;
  }
}
