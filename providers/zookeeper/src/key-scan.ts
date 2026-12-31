/**
 * The Keys panel's level page: the children of one node, a page at a time.
 *
 * The request's pattern is split at its last `/`: what stands before it is the node, and what follows is what each
 * name must begin with, so a half-typed name filters its level. A cursor is `after:` and the base64url of the last
 * name of the page; it crossed the browser, so one that is not exactly what this module writes is refused before
 * anything is sent.
 */
import type { KeyScanAnswer, KeyScanRequest } from "@libredb/provider-sdk/calls";
import type { Reader } from "./client";
import { refusedBeforeSend } from "./errors";
import { type Child, childrenOf } from "./level";
import { EMPTY_PART, pathRefusal } from "./paths";
import { NO_READ } from "./rows";

/** The contract's word for a level's start and its end. */
const LEVEL_END = "0";
const CURSOR_PREFIX = "after:";

const WHOLE_WALK = "ZooKeeper is listed one level at a time. Nothing was sent.";
const NO_PATH = "A path begins with /. Nothing was sent.";
const FOREIGN_CURSOR = "This page mark was not written for this level. Open the node again. Nothing was sent.";
const TOO_SMALL = "A page of nodes takes a count of 2 or more. Nothing was sent.";
const NOT_WRITTEN = "Studio cannot write these names.";

const cursorAfter = (name: string): string => `${CURSOR_PREFIX}${Buffer.from(name, "utf8").toString("base64url")}`;

/** The name a cursor goes on behind. */
function nameOf(cursor: string, prefix: string): string {
  const name = Buffer.from(cursor.slice(CURSOR_PREFIX.length), "base64url").toString("utf8");
  if (cursor !== cursorAfter(name) || name === "" || name.includes("/") || !name.startsWith(prefix)) {
    throw refusedBeforeSend(FOREIGN_CURSOR);
  }
  return name;
}

const typeOf = ({ stat }: Child): string => {
  if (stat === undefined) return NO_READ;
  return stat.ephemeralOwner === BigInt(0) ? "node" : "ephemeral";
};

const isFolder = ({ stat }: Child): boolean => stat !== undefined && stat.numChildren > 0;

/** As many of `children` as a page of `count` holds, where one that has children itself takes two places. */
function fitting(children: readonly Child[], count: number): readonly Child[] {
  let places = 0;
  const end = children.findIndex((child) => {
    places += isFolder(child) ? 2 : 1;
    return places > count;
  });
  return end === -1 ? children : children.slice(0, end);
}

export async function keyScanPage(reader: Reader, request: KeyScanRequest): Promise<KeyScanAnswer> {
  if (request.level !== true) throw refusedBeforeSend(WHOLE_WALK);
  const { pattern = "", cursor, count } = request;
  // The root is the one folder of the first level. A pattern begins with "/", so the root itself is no key of a level.
  if (pattern === "") return { keys: [], prefixes: ["/"], types: {}, total: 0, cursor: LEVEL_END };
  if (!pattern.startsWith("/")) throw refusedBeforeSend(NO_PATH);
  if (count < 2) throw refusedBeforeSend(TOO_SMALL);
  const end = pattern.lastIndexOf("/");
  const [parent, prefix] = [pattern.slice(0, end) || "/", pattern.slice(end + 1)];
  // Behind the first "/" of "//" stands an empty name, and before the second one the root would be read.
  const wrong = pattern.startsWith("//") ? EMPTY_PART : pathRefusal(parent);
  if (wrong !== undefined) throw refusedBeforeSend(`${wrong} Nothing was sent.`);
  const after = cursor === LEVEL_END ? undefined : nameOf(cursor, prefix);
  const { children, skipped, last } = await childrenOf(reader, parent, { prefix, after }, count);
  const shown = fitting(children, count);
  const goesOnBehind = shown.length < children.length ? shown.at(-1)?.name : last;
  // Those behind the end of this page are counted by the next one.
  const passed = skipped.filter((name) => goesOnBehind === undefined || name <= goesOnBehind).length;
  return {
    keys: shown.map(({ path }) => path),
    prefixes: shown.filter(isFolder).map(({ path }) => `${path}/`),
    types: Object.fromEntries(shown.map((child) => [child.path, typeOf(child)])),
    total: 0,
    cursor: goesOnBehind === undefined ? LEVEL_END : cursorAfter(goesOnBehind),
    ...(passed === 0 ? {} : { skipped: { count: passed, reason: NOT_WRITTEN } }),
  };
}
