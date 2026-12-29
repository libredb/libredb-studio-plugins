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
  kv,
  type Row,
  table,
  version,
  type WriteResult,
} from "@libredb/libredb";
import { parseChangesNumber } from "@libredb/provider-sdk/values";
import { LibreDBQueryError } from "./errors";
import { typeText } from "./nullable";
import { entriesOf } from "./scan";

/** What a write to LibreDB's own keys is refused with. */
const LIBREDB_RESERVED_KEY =
  "This key is LibreDB's own: its catalog and its indexes are written by the library alone, together with the rows they describe.";

/** `key` as a command line names it: quoted where the console would end the key at a space or take a quote away. */
function typed(key: string): string {
  return /[\s'"]/.test(key) ? `'${key.replaceAll("'", `'"'"'`)}'` : key;
}

/** Whether the lens of a table or a collection can read `value`, which it decodes without a U+FEFF in front of it. */
function isJson(value: Uint8Array): boolean {
  try {
    JSON.parse(new TextDecoder().decode(value));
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
    const { primaryKey, columns } = entry.schema;
    // LibreDB before 0.4.0 recorded types that do not exist, and now no lens opens such a table. It has no index and
    // never had one, so a row of it is deleted as any key is.
    const odd = Object.entries(columns).find(([, type]) => !/^(string|number|boolean|object)\??$/.test(typeText(type)));
    if (odd !== undefined) {
      const column = `${JSON.stringify(odd[0])}: ${JSON.stringify(odd[1])}`;
      return {
        put() {
          throw new LibreDBQueryError(
            `The table ${name} has a column of a type that LibreDB does not have, ${column}, and LibreDB ${version} refuses to open such a table, to the application as well. Its rows can still be read and deleted here. To write them, the application copies them into a new table whose columns are string, number, boolean or object.`,
          );
        },
        delete: () => kv(db).delete(key),
      };
    }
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

/** What helps where `key` holds no JSON. The text may be the only copy, and its index entries stay when it is deleted. */
function wayOut(key: string): string {
  return `Read it with get ${typed(key)}, and delete it if it is not needed: delete ${typed(key)}. If a put is refused after that as well, the application has to build the index again with createIndex.`;
}

/**
 * The refusal of a `put` for which the lens met a stored value that is no JSON, or undefined where there is none. To
 * move the index entries of `key` it reads what `key` holds, and to check a unique index every row beside it, so the
 * refusal names the one that is broken: `key` itself may be a good document, which nobody should delete.
 */
function unreadable(db: Database, key: string): LibreDBQueryError | undefined {
  const name = key.slice(0, key.indexOf(":"));
  const broken = db.transact((tx) => {
    const stored = tx.get(Buffer.from(key));
    if (stored !== undefined && !isJson(stored)) return key;
    // Every key that begins with "<name>:", since ";" is the character behind ":".
    for (const row of entriesOf(tx, Buffer.from(`${name}:`), Buffer.from(`${name};`))) {
      if (!isJson(row.value)) return row.key;
    }
    return undefined;
  });
  if (broken === undefined) return undefined;
  return new LibreDBQueryError(
    broken === key
      ? `What ${key} holds now is no JSON, so the index entries of it are not known, and nothing was written. ${wayOut(key)}`
      : `What ${broken} holds is no JSON, so the unique indexes of ${name} cannot be checked, and nothing was written. ${wayOut(broken)}`,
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
    if (error instanceof SyntaxError) throw unreadable(db, key) ?? error;
    throw error;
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
