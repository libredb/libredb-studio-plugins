/**
 * The Keys panel's level page: the keys and folders right below one prefix, a page at a time.
 *
 * The pattern is the prefix itself, so a half-typed name filters its level. A cursor is `after:` and the base64url of
 * the last name of the page; it crossed the browser, so one that is not exactly what this module writes is refused
 * before anything is sent.
 */
import type { KeyScanAnswer, KeyScanRequest } from "@libredb/provider-sdk/calls";
import type { Send, Whole } from "./client";
import { refusedBeforeSend } from "./errors";
import { keyRefusal, mayBeReplaced, prefixRefusal } from "./keys";
import { namesBehind } from "./level";
import { NO_TOKEN } from "./notices";

const SEPARATOR = "/";
/** The contract's word for a level's start and its end. */
const LEVEL_END = "0";
const CURSOR_PREFIX = "after:";

const cursorAfter = (name: string): string => `${CURSOR_PREFIX}${Buffer.from(name, "utf8").toString("base64url")}`;

/** The name a cursor goes on behind. */
function nameOf(cursor: string, pattern: string): string {
  const name = Buffer.from(cursor.slice(CURSOR_PREFIX.length), "base64url").toString("utf8");
  if (cursor !== cursorAfter(name) || name === "" || !name.startsWith(pattern)) {
    throw refusedBeforeSend("This page mark was not written for this level. Open the folder again.");
  }
  return name;
}

const OUTCOMES: Readonly<Record<Exclude<Whole, "yes">, KeyScanAnswer["readOutcome"]>> = Object.freeze({
  no: { scope: "incomplete", endReason: "This token may not read every key here." },
  unknown: { scope: "unknown", endReason: NO_TOKEN },
});

export async function keyScanPage(send: Send, request: KeyScanRequest): Promise<KeyScanAnswer> {
  if (request.level !== true) throw refusedBeforeSend("Consul's keys are listed one level at a time.");
  const { pattern = "", cursor, count } = request;
  const wrong = prefixRefusal(pattern);
  if (wrong !== undefined) throw refusedBeforeSend(wrong);
  const after = cursor === LEVEL_END ? undefined : nameOf(cursor, pattern);
  const { names, more, whole } = await namesBehind(send, { prefix: pattern, separator: SEPARATOR, after }, count);
  /** A key named like the folder it stands in, which Consul stores, is a key of that level. */
  const isFolder = (name: string): boolean => name.length > pattern.length && name.endsWith(SEPARATOR);
  const opens = (name: string): boolean =>
    !mayBeReplaced(name) && (isFolder(name) ? prefixRefusal(name) : keyRefusal(name)) === undefined;
  const shown = names.filter(opens);
  const skipped = names.length - shown.length;
  return {
    keys: shown.filter((name) => !isFolder(name)),
    prefixes: shown.filter(isFolder),
    types: {},
    total: 0,
    cursor: more ? cursorAfter(names.at(-1) as string) : LEVEL_END,
    ...(skipped === 0
      ? {}
      : {
          skipped: { count: skipped, reason: "Studio cannot open these names here. kv get -recurse lists them." },
        }),
    ...(whole === "yes" ? {} : { readOutcome: OUTCOMES[whole] }),
  };
}
