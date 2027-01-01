/**
 * The key of an entry in the key browser: the naming context it stands in, and then each name from the top down, with
 * "/" between them. `writeDn` writes no "/", so a key is turned round into its distinguished name by its "/" alone.
 */

/** The distinguished name a key stands for. */
export function dnOf(key: string): string {
  return key.replace(/\/$/, "").split("/").reverse().join(",");
}

/** Whether `name` is the key of an entry and not the name of an object class, which holds no "=". */
export const isEntryKey = (name: string): boolean => name.includes("=");
