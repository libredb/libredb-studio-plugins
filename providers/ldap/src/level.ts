/**
 * The entries directly below one, in the order of their names. A server answers in an order of its own, so a level is
 * read before it is shown, as far as its bound, and the newest one is kept for the pages behind the first.
 */
import { BOUNDS } from "./bounds";
import type { Reader } from "./client";
import { isClosed } from "./closed";
import { NotAName, parseDn, type RelativeName, sameName, writeName } from "./dn";
import { LdapError } from "./errors";
import { beginsWith, EVERY_ENTRY } from "./filter";
import type { Entry } from "./messages";
import { CODES } from "./refusals";
import { textsOf } from "./root";
import { gather, type GatherEnd } from "./search";

export interface Child {
  /** Its name below the parent, as a key writes it. */
  readonly name: string;
  readonly type: string;
  readonly isFolder: boolean;
}

export interface Level {
  /** In the order of their code units. */
  readonly children: readonly Child[];
  /** Why there may be more, undefined where these are all. */
  readonly incomplete: string | undefined;
  /** The entries a server gave that are not directly below the parent. */
  readonly strays: number;
}

const TYPE_START = "Type the start of a name, such as uid=ab.";
const MORE = `This level has more than 10,000 entries. ${TYPE_START}`;
const SIZE_LIMIT = `The server ends an answer here for this sign-in (size limit). There are more entries. ${TYPE_START}`;
const TIME_LIMIT = `The server stopped at a time limit. Entries may be missing. ${TYPE_START}`;
const ADMIN_LIMIT = `The server stopped at a limit of its administrator. Entries may be missing. ${TYPE_START}`;
const TOO_LARGE = `This level is larger than can be read at once. ${TYPE_START}`;

function whyIncomplete(end: GatherEnd): string | undefined {
  if (end === "whole") return undefined;
  if (end === "more") return MORE;
  if ("bound" in end) return TOO_LARGE;
  const { code } = end.result;
  if (code === CODES.sizeLimitExceeded) return SIZE_LIMIT;
  if (code === CODES.adminLimitExceeded) return ADMIN_LIMIT;
  if (code === CODES.timeLimitExceeded) return TIME_LIMIT;
  return `The server ended this level with code ${code}. Entries may be missing. ${TYPE_START}`;
}

/** What an entry is called by, the first of its classes that is one of these: servers give them in any order. */
const KNOWN_TYPES = [
  "referral",
  "organizationalUnit",
  "domain",
  "container",
  "computer",
  "user",
  "group",
  "groupOfNames",
  "groupOfUniqueNames",
  "posixGroup",
  "inetOrgPerson",
  "person",
  "organization",
] as const;
/** The longest word the key browser takes beside a key. */
const MAX_TYPE = 64;

function typeOf(classes: readonly string[]): string {
  const has = new Set(classes.map((name) => name.toLowerCase()));
  const known = KNOWN_TYPES.find((name) => has.has(name.toLowerCase()));
  const last = classes.findLast((name) => name.toLowerCase() !== "top" && /^[A-Za-z0-9.-]+$/.test(name));
  const type = known ?? last ?? "entry";
  return type.length > MAX_TYPE ? "entry" : type;
}

/** Whether an entry may have others below it. Where a server does not say, a person, a contact or a group has none. */
function isFolder(entry: Entry, classes: readonly string[]): boolean {
  const [said] = textsOf(entry, "hasSubordinates");
  if (said !== undefined) return said.toUpperCase() === "TRUE";
  const has = new Set(classes.map((name) => name.toLowerCase()));
  return has.has("computer") || !["person", "contact", "group"].some((name) => has.has(name));
}

/**
 * The filter for names that begin with `typed`, or undefined where it says too little or cannot be asked for. Half an
 * escape at its end is left out: what it will stand for is not known yet.
 */
export function typedFilter(typed: string): Buffer | undefined {
  const whole = typed.replace(/(?<!\\)((?:\\\\)*)\\[0-9a-fA-F]?$/, "$1");
  let name: RelativeName | undefined;
  try {
    [name] = parseDn(whole);
  } catch (error) {
    if (!(error instanceof NotAName)) throw error;
    return undefined;
  }
  const [first] = name ?? [];
  if (first === undefined || first.value.length === 0 || whole.includes("=#")) return undefined;
  const { type, value } = first;
  return /^[A-Za-z]/.test(type) && !isClosed(type) ? beginsWith(type, value) : undefined;
}

const byCodeUnit = (one: Child, other: Child): number => (one.name < other.name ? -1 : one.name > other.name ? 1 : 0);

async function readOnce(reader: Reader, parent: string, filter: Buffer): Promise<Level> {
  const above = parseDn(parent);
  const children = new Map<string, Child>();
  let strays = 0;
  const end = await gather(
    reader,
    {
      base: parent,
      scope: "one",
      filter,
      attributes: ["objectClass", "hasSubordinates"],
      // A part of the directory on another server stands in the level as the entry that names it.
      showsReferrals: true,
    },
    { size: BOUNDS.levelPageEntries, entries: BOUNDS.levelEntries, bytes: BOUNDS.levelBytes },
    (entry) => {
      const name = nameBelow(entry.dn, above);
      if (name === undefined) {
        strays += 1;
        return;
      }
      const classes = textsOf(entry, "objectClass");
      const type = typeOf(classes);
      children.set(name, { name, type, isFolder: type !== "referral" && isFolder(entry, classes) });
    },
  );
  return { children: [...children.values()].sort(byCodeUnit), incomplete: whyIncomplete(end), strays };
}

/** The name of the entry `dn` below `above`, or undefined where it does not stand directly below it. */
function nameBelow(dn: string, above: readonly RelativeName[]): string | undefined {
  try {
    const [own, ...rest] = parseDn(dn);
    return own !== undefined && sameName(rest, above) ? writeName(own) : undefined;
  } catch (error) {
    if (!(error instanceof NotAName)) throw error;
    return undefined;
  }
}

/** The codes of a server that does not ask the filter of this attribute, for which the level is read without it. */
const NOT_ASKED: ReadonlySet<number> = new Set([
  CODES.noSuchAttribute,
  CODES.undefinedAttributeType,
  CODES.inappropriateMatching,
  CODES.invalidAttributeSyntax,
  CODES.unwillingToPerform,
]);

/**
 * The level below `parent` whose names may begin with `typed`. What is typed is asked for as a filter where it can be,
 * which reaches names behind the bound of a level, and the level is read without it where that finds nothing: an
 * attribute may have no rule for the beginning of a value.
 */
export async function readLevel(reader: Reader, parent: string, typed: string): Promise<Level> {
  const filter = typedFilter(typed);
  if (filter !== undefined) {
    try {
      const level = await readOnce(reader, parent, filter);
      if (level.children.length > 0 || level.incomplete !== undefined) return level;
    } catch (error) {
      const code = error instanceof LdapError ? error.facts.code : undefined;
      if (code === undefined || !NOT_ASKED.has(code)) throw error;
    }
  }
  return readOnce(reader, parent, EVERY_ENTRY.bytes);
}

/** The newest level of a session, for the pages behind its first. */
export interface KeptLevel {
  set(parent: string, typed: string, level: Level): void;
  get(parent: string, typed: string): Level | undefined;
}

export function createKeptLevel(keptMs: number = BOUNDS.levelKeptMs): KeptLevel {
  let kept: { readonly of: string; readonly level: Level; readonly until: number } | undefined;
  const nameOf = (parent: string, typed: string): string => JSON.stringify([parent, typed]);
  return {
    set(parent, typed, level) {
      kept = { of: nameOf(parent, typed), level, until: Date.now() + keptMs };
    },
    get: (parent, typed) => (kept?.of === nameOf(parent, typed) && Date.now() < kept.until ? kept.level : undefined),
  };
}
