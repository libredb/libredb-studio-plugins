/**
 * The key browser's page of one level. Without a pattern it lists the naming contexts, which the server named as the
 * session was opened. Any other pattern is split at its last "/": the entry in front of it, and what each name below
 * that has to begin with, so a half-typed name filters its level.
 *
 * A cursor is `after:` and the base64url of the last name of the page. It crossed the browser, so one that is not
 * exactly what this module writes is refused before anything is sent.
 */
import type { KeyScanAnswer, KeyScanRequest } from "@libredb/provider-sdk/calls";
import type { Reader } from "./client";
import { NotAName, parseDn, sameName, writeDn } from "./dn";
import { dnOf } from "./entry-keys";
import { refusedBeforeSend } from "./errors";
import { type Child, type KeptLevel, type Level, readLevel } from "./level";
import type { Root } from "./root";

/** The contract's word for a level's start and its end. */
const LEVEL_END = "0";
const CURSOR_PREFIX = "after:";

const WHOLE_WALK = "LDAP is listed one level at a time. Nothing was sent.";
const FOREIGN_CURSOR = "This page mark was not written for this level. Open the entry again. Nothing was sent.";
const TOO_SMALL = "A page of entries takes a count of 2 or more. Nothing was sent.";
const NO_CONTEXT = "The server names no naming context to this sign-in. Set a Base DN.";
const STRAYS = "Entries of another level.";
const CAPITALS = "Names that differ in capitals from what was typed.";

const cursorAfter = (name: string): string => `${CURSOR_PREFIX}${Buffer.from(name, "utf8").toString("base64url")}`;

/** The name a cursor goes on behind. */
function nameOf(cursor: string, typed: string): string {
  const name = Buffer.from(cursor.slice(CURSOR_PREFIX.length), "base64url").toString("utf8");
  if (cursor !== cursorAfter(name) || name === "" || name.includes("/") || !name.startsWith(typed)) {
    throw refusedBeforeSend(FOREIGN_CURSOR);
  }
  return name;
}

/** As many of `children` as a page of `count` holds, where one that is a folder as well takes two places. */
function fitting(children: readonly Child[], count: number): readonly Child[] {
  let places = 0;
  const end = children.findIndex((child) => {
    places += child.isFolder ? 2 : 1;
    return places > count;
  });
  return end === -1 ? children : children.slice(0, end);
}

/** The naming contexts, and the Base DN where it is none of them. */
function rootsOf({ contexts }: Root, baseDn: string | undefined): readonly Child[] {
  const names = new Map<string, Child>();
  const known = contexts.flatMap((context) => {
    try {
      return [parseDn(context)];
    } catch (error) {
      // A context in a spelling that cannot be read is no place to go down from.
      if (!(error instanceof NotAName)) throw error;
      return [];
    }
  });
  const base = baseDn === undefined ? undefined : parseDn(baseDn);
  if (base !== undefined && !known.some((context) => sameName(context, base))) known.push(base);
  for (const context of known) {
    const name = writeDn(context);
    // The root of a domain controller's directory may be the empty name, which is no folder.
    if (name !== "") names.set(name, { name, type: "context", isFolder: true });
  }
  return [...names.values()].sort((a, b) => (a.name < b.name ? -1 : 1));
}

function parentOf(key: string): string {
  const parent = dnOf(key);
  try {
    if (!key.split("/").includes("") && parseDn(parent).length > 0) return parent;
  } catch (error) {
    if (!(error instanceof NotAName)) throw error;
  }
  throw refusedBeforeSend("A key begins with a naming context, such as dc=example,dc=test/. Nothing was sent.");
}

/** What is asked for of an answer: the key in front of each name, and what the names begin with. */
interface Asked {
  readonly above: string;
  readonly typed: string;
  readonly cursor: string;
  readonly count: number;
}

function pageOf({ children, incomplete, strays }: Level, { above, typed, cursor, count }: Asked): KeyScanAnswer {
  const after = cursor === LEVEL_END ? undefined : nameOf(cursor, typed);
  const wanted = children.filter(({ name }) => name.startsWith(typed));
  const capitals = children.filter(
    ({ name }) => !name.startsWith(typed) && name.toLowerCase().startsWith(typed.toLowerCase()),
  ).length;
  const behind = after === undefined ? wanted : wanted.filter(({ name }) => name > after);
  const shown = fitting(behind, count);
  const last = shown.length < behind.length ? shown.at(-1) : undefined;
  const key = ({ name }: Child): string => `${above}${name}`;
  // What is left out is of the level and not of a page, so its first page says it.
  const skipped = after === undefined ? strays + capitals : 0;
  return {
    keys: shown.map(key),
    prefixes: shown.filter((child) => child.isFolder).map((child) => `${key(child)}/`),
    types: Object.fromEntries(shown.map((child) => [key(child), child.type])),
    total: 0,
    cursor: last === undefined ? LEVEL_END : cursorAfter(last.name),
    ...(skipped === 0
      ? {}
      : {
          skipped: {
            count: skipped,
            reason: [...(capitals === 0 ? [] : [CAPITALS]), ...(strays === 0 ? [] : [STRAYS])].join(" "),
          },
        }),
    ...(incomplete === undefined ? {} : { readOutcome: { scope: "incomplete" as const, endReason: incomplete } }),
  };
}

export async function keyScanPage(
  reader: Reader,
  root: Root,
  kept: KeptLevel,
  request: KeyScanRequest,
): Promise<KeyScanAnswer> {
  if (request.level !== true) throw refusedBeforeSend(WHOLE_WALK);
  const { pattern = "", cursor, count } = request;
  if (count < 2) throw refusedBeforeSend(TOO_SMALL);
  const end = pattern.lastIndexOf("/");
  if (end === -1) {
    const children = rootsOf(root, reader.options.baseDn);
    const page = pageOf({ children, incomplete: undefined, strays: 0 }, { above: "", typed: pattern, cursor, count });
    return children.length > 0 ? page : { ...page, readOutcome: { scope: "unknown", endReason: NO_CONTEXT } };
  }
  const [above, typed] = [pattern.slice(0, end + 1), pattern.slice(end + 1)];
  const parent = parentOf(pattern.slice(0, end));
  const asked = { above, typed, cursor, count };
  // A mark that is none is refused before the level is read.
  if (cursor !== LEVEL_END) nameOf(cursor, typed);
  // The first page reads the level anew, so that opening it again shows what is there now.
  const held = cursor === LEVEL_END ? undefined : kept.get(parent, typed);
  const level = held ?? (await readLevel(reader, parent, typed));
  if (held === undefined) kept.set(parent, typed, level);
  return pageOf(level, asked);
}
