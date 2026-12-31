/**
 * Objects whose keys are a database's own.
 *
 * JavaScript takes a key that is a number for a place in a list, and V8 keeps the values of such keys in one from 0 on. An
 * object that is given such a key after it was made gets room for half as many places again as the key names: made key by
 * key, by `Object.fromEntries` or a spread too, `{"1000":1}` takes 12 KB, and 200 bytes where `JSON.parse` makes it, which
 * knows all of its keys before (MEASURED 2026-12-30 under Node.js 24.24: every key up to 1,023 past the last one is so,
 * while the list has at most 5,000 places).
 *
 * On Bun 1.5 an object takes the same however it was made, up to 8 KB for a key below 1,000.
 */

/** Whether `key` begins with a digit, as each one that is a place in a list does. */
function beginsWithDigit(key: string): boolean {
  const code = key.charCodeAt(0);
  return code >= 0x30 && code <= 0x39;
}

/** The object of `entries` that `JSON.parse` begins, with every key it will have. */
function parsedRecord<Value>(entries: readonly (readonly [key: string, value: Value])[]): Record<string, Value> {
  const members = entries.map(([key]) => `${JSON.stringify(key)}:null`);
  const record = JSON.parse(`{${members.join(",")}}`) as Record<string, Value>;
  for (const [key, value] of entries) record[key] = value;
  return record;
}

/**
 * The object `Object.fromEntries` makes of `entries`, which a key `__proto__` is a key of too, but where one of the keys is
 * a number in the memory that `JSON.parse` takes for it. A package makes the objects of its rows with it where their keys
 * come from the database: a map, a document, a record.
 */
export function compactRecord<Value>(
  entries: readonly (readonly [key: string, value: Value])[],
): Record<string, Value> {
  const record: Record<string, Value> = {};
  for (const [key, value] of entries) {
    // Set in an object that does not have it, this name is no key of it.
    if (beginsWithDigit(key) || key === "__proto__") return parsedRecord(entries);
    // Twice as fast as `Object.fromEntries`.
    record[key] = value;
  }
  return record;
}
