/**
 * The Keys panel's level page: the children of one node, a page at a time.
 *
 * The request's pattern is split at its last `/`: what stands before it is the node, and the whole pattern is what
 * each name must begin with, so a half-typed name filters its level. gNMI has no paging, so every page reads the level
 * again and cuts it here. A cursor is `after:` and the base64url of the last key of the page; it crossed the browser,
 * so one that is not exactly what this module writes for that level is refused before anything is sent.
 */
import type { CallContext, KeyScanAnswer, KeyScanRequest } from "@libredb/provider-sdk/calls";
import { RequestRefusal } from "./errors";
import { elementText, emptyReason, readLevel, UNNAMED } from "./levels";
import { compareUtf8, parseKeysPath, type Path, segment } from "./paths";
import type { GnmiSession } from "./session";

/** The contract's word for a level's start and its end. */
const LEVEL_END = "0";
const CURSOR_PREFIX = "after:";

const WHOLE_WALK_REFUSED =
  "A gNMI target's tree is browsed one level at a time. There is no walk of every key, because it would read the whole device. Nothing was sent.";
const FOREIGN_CURSOR_REFUSED =
  "This page mark was not written for this level, so nothing was read. Open the folder again to start from the top.";

function cursorAfter(key: string): string {
  return `${CURSOR_PREFIX}${Buffer.from(key, "utf8").toString("base64url")}`;
}

/** The text of the entry a cursor names on the level under `head`. */
function cursorEntry(cursor: string, head: string): string {
  const key = Buffer.from(cursor.slice(CURSOR_PREFIX.length), "base64url").toString("utf8");
  const name = key.slice(head.length);
  if (cursor !== cursorAfter(key) || !key.startsWith(head) || name === "" || name.includes("/")) {
    throw new RequestRefusal("bad-cursor", FOREIGN_CURSOR_REFUSED);
  }
  return elementText(parseKeysPath(name)[0] as Path[number]);
}

export async function keyScanPage(
  session: GnmiSession,
  request: KeyScanRequest,
  ctx: CallContext,
): Promise<KeyScanAnswer> {
  if (request.level !== true) throw new RequestRefusal("whole-walk", WHOLE_WALK_REFUSED);
  const pattern = request.pattern ?? "";
  const separator = pattern.lastIndexOf("/");
  const parent = separator === -1 ? [] : parseKeysPath(pattern.slice(0, separator));
  // The keys of a page begin with the pattern as it was sent, so the head is copied and not written again.
  const head = pattern.slice(0, separator + 1);
  const filter = pattern.slice(separator + 1);
  const after = request.cursor === LEVEL_END ? undefined : cursorEntry(request.cursor, head);

  const level = await readLevel(session, parent, ctx);
  const remaining = level.names.filter(
    (name) => (after === undefined || compareUtf8(name.text, after) > 0) && segment(name.element).startsWith(filter),
  );
  const page = remaining.slice(0, request.count);
  const spelled = (folder: boolean): string[] =>
    page.filter((name) => name.folder === folder).map((name) => `${head}${segment(name.element)}`);
  const last = page.at(-1);
  const outcome =
    level.incomplete !== undefined
      ? { scope: "incomplete" as const, endReason: level.incomplete.reason }
      : level.names.length === 0
        ? { scope: "unknown" as const, endReason: emptyReason(level) }
        : undefined;
  return {
    keys: spelled(false),
    prefixes: spelled(true).map((folder) => `${folder}/`),
    types: {},
    total: 0,
    cursor:
      last === undefined || page.length === remaining.length
        ? LEVEL_END
        : cursorAfter(`${head}${segment(last.element)}`),
    // Studio adds this up over the pages, and every page reads the whole level.
    ...(level.unnamed === 0 || after !== undefined ? {} : { skipped: { count: level.unnamed, reason: UNNAMED } }),
    ...(outcome === undefined ? {} : { readOutcome: outcome }),
  };
}
