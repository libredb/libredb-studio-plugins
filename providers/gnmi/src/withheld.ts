/**
 * The nodes whose values never leave the client: key material, known by the node's own name.
 *
 * A target decides what an account may read, and an account that may not write still reads password hashes and shared
 * keys on most devices, so the client drops these values itself, at any depth and before a row, a source text or an
 * error is built from an answer. The names are those the OpenConfig and IETF modules give such nodes, and every name
 * that ends as such a name does. A vendor's own name for a secret that is neither is not known here; the package's
 * document says so.
 *
 * One name is told by its value: `key` is a secret as a leaf, in the IETF modules for SNMP and for IPsec, and a list
 * of keys with their ids in OpenConfig and in ietf-key-chain. So it is withheld where its value holds no nodes. As the
 * name of a list's key it only tells entries apart: the path shows it, and so may a leaf that repeats what the path
 * says. In a list inside a JSON value nothing says which member is the key, so there it is withheld.
 *
 * Kept on purpose: names that look near and hold no key, such as `key-id`, `password-version` or an SNMP `community`
 * list, and `ssh-key`, which OpenConfig's user list holds as the user's public key.
 */
import type { Path } from "./paths";
import { cellText, isObject, type JsonValue } from "./values";

const NAMES: ReadonlySet<string> = new Set([
  "admin-password-hashed",
  "authentication-key",
  "cleartext-key",
  "cleartext-symmetric-key",
  "encrypted-symmetric-key",
  "ha-key",
  "ha-key-hashed",
  "hexadecimal-string",
  "hidden-symmetric-key",
  "key-clear-text",
  "key-string",
  "key-value",
  "keystring",
  "ospfv2-key",
  "ospfv3-key",
  "passwd",
  "password-hash",
  "password-hashed",
  "pre-shared-key",
  "secret-key",
  "secret-key-hashed",
  "symmetric-key",
]);

const ENDINGS = ["password", "passphrase", "secret", "psk", "private-key"] as const;

function plainName(name: string): string {
  return name
    .slice(name.indexOf(":") + 1)
    .toLowerCase()
    .replaceAll("_", "-");
}

/** Whether a node called `name`, with or without its module prefix, holds key material whatever its value is. */
export function isWithheldName(name: string): boolean {
  const local = plainName(name);
  return NAMES.has(local) || ENDINGS.some((ending) => local.endsWith(ending));
}

/** Whether a value holds nodes of its own: an object, or a list with one in it. */
function holdsNodes(value: JsonValue | undefined): boolean {
  return isObject(value) || (Array.isArray(value) && value.some((item) => isObject(item)));
}

/** The values that list keys called `key` have on `path`. */
export function statedKeys(path: Path): ReadonlySet<string> {
  const stated = new Set<string>();
  for (const { key } of path) {
    for (const [name, value] of Object.entries(key)) if (plainName(name) === "key") stated.add(value);
  }
  return stated;
}

/** Whether the node called `name` with this value holds key material that its path does not show already. */
export function isWithheldNode(name: string, value: JsonValue, stated: ReadonlySet<string>): boolean {
  if (isWithheldName(name)) return true;
  return plainName(name) === "key" && !holdsNodes(value) && !stated.has(cellText(value));
}

/** How many values an answer lost, and how many of them were whole containers or lists. */
export interface Withheld {
  values: number;
  containers: number;
}

export function nothingWithheld(): Withheld {
  return { values: 0, containers: 0 };
}

/** Counts one dropped value. */
export function countWithheld(count: Withheld, value: JsonValue | undefined): void {
  count.values++;
  if (holdsNodes(value)) count.containers++;
}

/** Removes every withheld member of `value`, at any depth, in place, and answers the names it took from `value` itself. */
export function withholdIn(value: JsonValue, count: Withheld, stated: ReadonlySet<string>): string[] {
  const names: string[] = [];
  if (Array.isArray(value)) for (const item of value) withholdIn(item, count, stated);
  else if (isObject(value)) {
    for (const [name, member] of Object.entries(value)) {
      if (isWithheldNode(name, member, stated)) {
        countWithheld(count, member);
        delete value[name];
        names.push(name);
      } else withholdIn(member, count, stated);
    }
  }
  return names;
}

/** The warning an answer carries when something of it was withheld; it names no value and no path. */
export function withheldWarning(count: Withheld): string | undefined {
  if (count.values === 0) return undefined;
  const values = count.values === 1 ? "1 value was" : `${count.values} values were`;
  const containers =
    count.containers === 0
      ? ""
      : count.containers === 1
        ? " One of them is a whole container, dropped with everything in it."
        : ` ${count.containers} of them are whole containers, dropped with everything in them.`;
  return `${values} withheld because of the node's name, such as a password, a shared secret or a private key.${containers}`;
}
