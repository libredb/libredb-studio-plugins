/**
 * The directory of the live checks as LDIF (RFC 2849): people, groups, names that need an escape, a level of a user's
 * own changes and, where it is asked for, entries and a level that are very large. Everybody in it is invented.
 */
import { createHash } from "node:crypto";
import { escapeValue } from "../../src/dn";

export interface SeedOptions {
  readonly base: string;
  /** A domain controller has its own base entry and classes of its own. */
  readonly isSamba: boolean;
  /** The entries of the large level, 0 for none. The other large entries come with them. */
  readonly large: number;
  /** What the invented passwords of the people begin with. */
  readonly word: string;
}

export const PEOPLE = 2_000;
/** The entries of the level whose entries are changed while it is read. */
export const CHANGED = 450;
/** The people who have a password. */
const WITH_PASSWORD = 40;

export const ODD_NAMES: readonly string[] = [
  "Smith, Ada",
  'the "best"',
  "a+b",
  "semi;colon",
  "less<more>",
  "back\\slash",
  "#hash",
  " lead",
  "trail ",
  "par(en)s*",
  "sl/ash",
  "eq=ual",
  "Gül Şahin",
  "山田太郎",
  "👩‍🚀",
  "two  blanks",
  "%2F",
];

type Pairs = readonly (readonly [name: string, value: string | Buffer])[];

function line(name: string, value: string | Buffer): string {
  const bytes = Buffer.from(value as string);
  const text = bytes.toString("latin1");
  const isPlain = /^(?:[!-9;=-~][ -~]*)?$/.test(text) && !text.endsWith(" ");
  return isPlain ? `${name}: ${text}` : `${name}:: ${bytes.toString("base64")}`;
}

export function* seed({ base, isSamba, large, word }: SeedOptions): Generator<string> {
  const entry = (dn: string, classes: readonly string[], pairs: Pairs): string =>
    `${[line("dn", dn), ...classes.map((name) => line("objectClass", name)), ...pairs.map(([name, value]) => line(name, value))].join("\n")}\n\n`;
  const classes = isSamba ? ["contact"] : ["top", "person", "organizationalPerson", "inetOrgPerson"];
  const key = isSamba ? "cn" : "uid";
  const person = (name: string, below: string, more: Pairs = []): string => {
    const own: Pairs = isSamba ? [] : [["uid", name]];
    return entry(`${key}=${name},${below}`, classes, [
      ...own,
      ["cn", name],
      ["sn", below === base || below === `ou=large,${base}` ? "Large" : `Name${name.length}`],
      ...more,
    ]);
  };
  const folder = (name: string): string =>
    entry(`ou=${name},${base}`, isSamba ? ["organizationalUnit"] : ["top", "organizationalUnit"], [["ou", name]]);

  if (!isSamba) yield entry(base, ["top", "domain"], [["dc", "example"]]);
  for (const name of ["people", "groups", "odd", "private", "empty", "changed", "large"]) yield folder(name);
  const people = `ou=people,${base}`;
  // A hash made for this file from an invented word, in an attribute that is open.
  const hash = `{SSHA}${createHash("sha1").update(`${word}-noted`).digest("base64")}`;
  for (let at = 0; at < PEOPLE; at += 1) {
    const password: Pairs = !isSamba && at < WITH_PASSWORD ? [["userPassword", `${word}-${at}`]] : [];
    // A domain controller takes one value of this attribute.
    const second: Pairs = isSamba ? [] : [["mail", "other@example.test"]];
    const mail: Pairs = [["mail", `user${at}@example.test`], ...(at === 1 ? second : [])];
    const noted: Pairs = at === 1 ? [["description", hash]] : [];
    yield person(`user${at}`, people, [...mail, ...password, ...noted]);
  }
  const members = Array.from({ length: 1_600 }, (_, at): Pairs[number] => ["member", `${key}=user${at},${people}`]);
  yield entry(`cn=staff,ou=groups,${base}`, isSamba ? ["group"] : ["top", "groupOfNames"], [
    ["cn", "staff"],
    ...members,
  ]);
  for (const name of ODD_NAMES) {
    yield entry(`cn=${escapeValue(Buffer.from(name))},ou=odd,${base}`, classes, [
      ["cn", name],
      ["sn", "odd"],
    ]);
  }
  for (const name of ["one", "two"]) yield person(name, `ou=private,${base}`);
  for (let at = 0; at < CHANGED; at += 1) yield person(`c${String(at).padStart(4, "0")}`, `ou=changed,${base}`);
  if (large === 0) return;
  for (let at = 0; at < large; at += 1) yield person(`l${String(at).padStart(6, "0")}`, `ou=large,${base}`);
  const many = Array.from({ length: 60_000 }, (_, at): Pairs[number] => ["member", `${key}=m${at},${people}`]);
  yield entry(`cn=members,${base}`, ["top", "groupOfNames"], [["cn", "members"], ...many]);
  yield person("photo", base, [["jpegPhoto", Buffer.alloc(5_000_000, Buffer.from("ff00d8", "hex"))]]);
  yield person(
    "wide",
    base,
    Array.from({ length: 1_200 }, (_, at) => [`cn;lang-x${String(at).padStart(4, "0")}`, `value ${at}`] as const),
  );
}
