/**
 * An access list as `zkCli.sh` writes it: entries of a scheme, an id and the letters of the rights, joined by commas.
 * An entry ends at its letters, so an id may hold commas and colons, as the name of a certificate and an address do.
 */
import type { AccessEntry } from "./records";

/** The letters of the rights with their bits, in the order `zkCli.sh` writes them. */
const RIGHTS = Object.freeze([
  ["c", 4],
  ["d", 8],
  ["r", 1],
  ["w", 2],
  ["a", 16],
] as const);
const ALL = 31;

/** The list of a node that is made without one, which is what `zkCli.sh` sends. */
export const OPEN_ACCESS: readonly AccessEntry[] = Object.freeze([
  Object.freeze({ permissions: ALL, scheme: "world", id: "anyone" }),
]);

const MAX_ENTRIES = 1_000;
const ENTRY = /([^:]+):(.*?):([cdrwa]+)(?:,|$)/y;
/** A user and the SHA-1 of it with its password, in base64. */
const DIGEST_ID = /^[^:]+:[A-Za-z0-9+/]{26}[AEIMQUYcgkosw048]=$/;

const FORM = "An access list is scheme:id:permissions, joined by commas, for example auth::cdrwa.";
const SCHEMES = "An access list takes the schemes world, auth, digest, ip, sasl and x509.";
const DIGEST =
  "A digest entry needs user:hash with the hash of 28 characters. To give yourself access, write auth::cdrwa.";

/** What is wrong with the id of a scheme, or undefined. A scheme that is not here is none the package sends. */
const ID_REFUSALS: Readonly<Record<string, (id: string) => string | undefined>> = Object.freeze({
  world: (id: string) => (id === "anyone" ? undefined : "world takes the id anyone and no other."),
  auth: (id: string) => (id === "" ? undefined : "auth takes no id, since it means your own sign-in: auth::cdrwa."),
  digest: (id: string) => (DIGEST_ID.test(id) ? undefined : DIGEST),
  ip: (id: string) => (id === "" ? "ip needs an address, for example ip:10.0.0.0/8:r." : undefined),
  sasl: (id: string) => (id === "" ? "sasl needs a user." : undefined),
  x509: (id: string) => (id === "" ? "x509 needs the name of a certificate." : undefined),
});

function permissionsOf(letters: string): number {
  return RIGHTS.reduce((bits, [letter, bit]) => (letters.includes(letter) ? bits | bit : bits), 0);
}

/** The letters of `permissions`, in the order `zkCli.sh` writes them. */
export function lettersOf(permissions: number): string {
  return RIGHTS.flatMap(([letter, bit]) => ((permissions & bit) === 0 ? [] : [letter])).join("");
}

/** The entries of `text`, or a sentence on what is wrong with it. */
export function readAccessList(text: string): readonly AccessEntry[] | string {
  const entries: AccessEntry[] = [];
  let at = 0;
  // A list that ends in a comma has an entry behind it that is none.
  while (at < text.length || entries.length === 0 || text.endsWith(",")) {
    ENTRY.lastIndex = at;
    const [found, scheme = "", id = "", letters = ""] = ENTRY.exec(text) ?? [];
    if (found === undefined || /\p{Cc}/u.test(id)) return FORM;
    at += found.length;
    if (!Object.hasOwn(ID_REFUSALS, scheme)) return SCHEMES;
    const refusal = ID_REFUSALS[scheme]?.(id);
    if (refusal !== undefined) return refusal;
    if (new Set(letters).size !== letters.length) return "An entry of an access list holds each letter once.";
    entries.push({ permissions: permissionsOf(letters), scheme, id });
    if (entries.length > MAX_ENTRIES) return "An access list takes at most 1,000 entries.";
  }
  return entries;
}
