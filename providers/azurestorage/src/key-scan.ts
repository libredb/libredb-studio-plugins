/**
 * The pages of the Keys panel: one key space of containers and the blobs in them, walked one level at a time or blob
 * by blob. The containers are the folders of the first level, and a name's own slashes make the folders below.
 *
 * A page is one answer of the service, whose place to go on from is the cursor. An answer without a name that goes on
 * is followed, for a few requests: a page without one is then given with its cursor, and the panel asks again.
 */
import type { KeyScanAnswer, KeyScanRequest } from "@libredb/provider-sdk/calls";
import { formatBytes } from "@libredb/provider-sdk/values";
import { askBlobs } from "./blobs";
import type { Send } from "./client";
import { readCursor, type Scope, writeCursor } from "./cursor";
import { AzureError, refusedBeforeSend } from "./errors";
import { joinKey, splitKey } from "./names";
import type { Resource } from "./requests";
import { type Listed, nameOf, readList } from "./xml";

const COUNT_MAX = 1_000;
const REQUESTS_MAX = 10;
const LONGEST_NAME = 1_024;

const ONE_CONTAINER =
  "A walk of blobs alone reads one container. Begin the prefix with its name and a slash, such as reports/.";
const FOREIGN = "This page's cursor is not one the Keys panel wrote. Start the walk again.";
const OTHER_WALK = "This cursor belongs to another container, prefix or level. Start the walk again.";
const CURSOR_TOO_LONG = "The place this list goes on from is too long for a cursor. Write a longer prefix.";

/** What one page holds, in the names of the key space. */
interface Names {
  readonly keys: readonly string[];
  readonly folders: readonly string[];
  readonly types: Readonly<Record<string, string>>;
}

/** What a request asks for, and the place it goes on from. */
function read({ cursor, pattern = "", count, ...request }: KeyScanRequest) {
  const level = request.level === true;
  if (!Number.isInteger(count) || count < 1 || count > COUNT_MAX) {
    throw refusedBeforeSend("A page holds 1 to 1,000 names.");
  }
  const address = splitKey(pattern);
  if (address === undefined && !level) throw refusedBeforeSend(ONE_CONTAINER);
  const scope: Scope = { container: address?.container, prefix: address?.blob ?? pattern, level };
  if (scope.prefix.length > LONGEST_NAME) throw refusedBeforeSend("A prefix holds at most 1,024 characters.");
  if (cursor === "0") return { scope, count, place: undefined };
  const place = readCursor(scope, cursor);
  if (place === undefined) throw refusedBeforeSend(FOREIGN);
  if (place === null) throw refusedBeforeSend(OTHER_WALK);
  return { scope, count, place };
}

async function askContainers(send: Send, prefix: string, count: number, marker?: string): Promise<Listed<string>> {
  const { bytes } = await send({
    row: "containers",
    count,
    ...(prefix === "" ? {} : { prefix }),
    ...(marker === undefined ? {} : { marker }),
  });
  return readList(bytes, {
    service: "blob",
    list: "Containers",
    items: ["Container"],
    read: (element) => nameOf(element, "blob"),
  });
}

/** One answer of the service for `scope`. */
async function ask(send: Send, { container, prefix, level }: Scope, count: number, marker?: string) {
  if (container === undefined) {
    const { items, next } = await askContainers(send, prefix, count, marker);
    return { names: { keys: [], folders: items.map((name) => `${name}/`), types: {} } satisfies Names, next };
  }
  const { items, next } = await askBlobs(send, {
    container,
    count,
    ...(prefix === "" ? {} : { prefix }),
    ...(level ? { delimiter: "/" } : {}),
    ...(marker === undefined ? {} : { marker }),
  });
  const types = new Map<string, string>();
  const folders: string[] = [];
  for (const { name, kind, size } of items) {
    const key = joinKey({ container, blob: String(name) });
    if (kind === "folder") folders.push(key);
    else types.set(key, kind === "blob" && typeof size === "number" ? formatBytes(size) : String(kind));
  }
  return { names: { keys: [...types.keys()], folders, types: Object.fromEntries(types) } satisfies Names, next };
}

const unique = (names: readonly string[]): readonly string[] => [...new Set(names)];

function answerOf({ keys, folders, types }: Names, { level }: Scope, cursor: string): KeyScanAnswer {
  return { keys, ...(level ? { prefixes: unique(folders) } : {}), cursor, types, total: 0 };
}

/** One page, `only` being the one resource the connection is for. */
export async function scanKeys(send: Send, request: KeyScanRequest, only?: Resource): Promise<KeyScanAnswer> {
  const { scope, count, place } = read(request);
  if (only !== undefined && scope.container === undefined) {
    const folders = only.kind === "container" && only.name.startsWith(scope.prefix) ? [`${only.name}/`] : [];
    return answerOf({ keys: [], folders, types: {} }, scope, "0");
  }
  let next = place;
  for (let requests = 1; ; requests += 1) {
    // oxlint-disable-next-line no-await-in-loop -- each request goes on from the place the one before it answered.
    const answer = await ask(send, scope, count, next);
    const { names } = answer;
    const moved = answer.next !== next;
    next = answer.next;
    if (next === undefined) return answerOf(names, scope, "0");
    if (!moved) throw new AzureError("database", "The server answered the same place twice, so the walk was stopped.");
    if (names.keys.length + names.folders.length > 0 || requests === REQUESTS_MAX) {
      const cursor = writeCursor(scope, next);
      if (cursor === undefined) throw new AzureError("query", CURSOR_TOO_LONG);
      return answerOf(names, scope, cursor);
    }
  }
}
