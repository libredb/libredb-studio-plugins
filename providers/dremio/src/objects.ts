/**
 * The tree, from Dremio's catalog alone, so nothing of it runs a statement: the spaces, the sources and the user's home,
 * the folders of each at any depth, and the tables, views, functions and files of one of them.
 *
 * A folder of several levels is one segment of a path, in Dremio's own spelling of its names (names.ts). A folder that
 * only stands in the storage of a source holds no table at any depth, and Dremio says so by its id, so the walk does not
 * enter it: a lake can have a million of them.
 */
import type {
  ColumnSchema,
  Container,
  DatabaseObject,
  KindCount,
  ObjectDetail,
  ObjectDetailBatch,
} from "@libredb/provider-sdk/calls";
import { isObject, type JsonObject, MAX_COLUMNS } from "./answer";
import type { Send } from "./client";
import { DremioError, isNotShown, refusedBeforeSend } from "./errors";
import { MAX_NAME, MAX_PARTS, namesOf, sameNames, shownNames, spelled } from "./names";
import { typeText } from "./values";

const MAX_OUTER = 1_000;
const MAX_FOLDERS = 2_000;
/** The most requests of one walk. */
const MAX_REQUESTS = 500;
const MAX_OBJECTS = 10_000;
const MAX_DESCRIBED = 100;
const PAGE_SIZE = 500;
/** The most pages in a row without an entry. */
const MAX_EMPTY_PAGES = 100;
/** How many entries are asked for at once. */
const AT_ONCE = 4;

const many = (count: number): string => count.toLocaleString("en-US");
const TOO_MANY_OUTER = `This server shows more than ${many(MAX_OUTER)} spaces and sources, more than the tree lists. Use the editor.`;
const TOO_MANY_FOLDERS = `This source has more than ${many(MAX_FOLDERS)} folders, more than the tree lists. Use the editor.`;
const TOO_MANY_REQUESTS = `The folders of this source take more than ${many(MAX_REQUESTS)} requests to list, more than the tree sends. Use the editor.`;
const TOO_MANY_OBJECTS = `This folder has more than ${many(MAX_OBJECTS)} entries, more than the tree lists. Use the editor.`;
const TOO_MANY_COLUMNS = `The table has more than ${many(MAX_COLUMNS)} columns, the most this package reads.`;
const NO_ENTRIES =
  "Dremio answered pages of a list without an entry in them, or one page twice, so its reading was given up.";
const NOT_SHOWN = "Dremio does not show this folder to this user.";
const NO_FOLDERS_BELOW = "The folders of a folder are listed with it. Nothing was sent.";
const NOT_A_PATH =
  "An object is named by its space or source, the folders it stands in, and its name. Nothing was sent.";
const leftOut = (count: number): string =>
  `${many(count)} more left out, whose name holds a control character or is longer than ${many(MAX_NAME)} characters`;
const NO_ENTRY = "The answer does not have the shape of a catalog entry.";

export interface TreeScope {
  readonly send: Send;
  readonly context: readonly string[] | undefined;
}

/** The form of the tokens Dremio hands out for the next page. */
const PAGE_TOKEN = /^[\x21-\x7e]{1,4096}$/;

function noEntry(): DremioError {
  return new DremioError("connection", NO_ENTRY);
}

/**
 * The folder the tree shows for what stands in a space or a source itself, since Studio lists objects below the last
 * level alone. It is written bare, and every folder of Dremio's is quoted, so it names none of them.
 */
const NO_FOLDER = "(not in a folder)";

/** By code point, which is the order of the bytes of UTF-8. */
function byName(left: { readonly name: string }, right: { readonly name: string }): number {
  return Buffer.compare(Buffer.from(left.name, "utf8"), Buffer.from(right.name, "utf8"));
}

/** Whether a segment can spell `name`, and a path hold it. */
const isName = (name: unknown): name is string => typeof name === "string" && namesOf(spelled([name])) !== undefined;

/** The names that lead to the container `path`: its space or source, and each folder in it. */
function namesTo(path: readonly string[]): readonly string[] {
  const [outer, folders, ...rest] = path;
  const inner = folders === undefined || folders === NO_FOLDER ? [] : namesOf(folders);
  if (outer === undefined || outer === "" || inner === undefined || rest.length > 0)
    throw refusedBeforeSend(NOT_A_PATH);
  return [outer, ...inner];
}

/** The names that lead to the object `path`. */
function namesToObject(path: readonly string[]): readonly string[] {
  const name = path.at(-1);
  if (path.length < 2 || name === undefined || name === "") throw refusedBeforeSend(NOT_A_PATH);
  return [...namesTo(path.slice(0, -1)), name];
}

/** The entry `names` leads to, held against that: a server that read the address in another way answers another one. */
async function readEntry(
  { send }: TreeScope,
  names: readonly string[],
  query: Readonly<Record<string, string>>,
): Promise<JsonObject> {
  const { body } = await send({ operation: "entry", parts: names, query });
  const { path, name } = body;
  const answered = Array.isArray(path) ? path : [name];
  if (!answered.every((each) => typeof each === "string") || !sameNames(answered, names)) throw noEntry();
  return body;
}

/** An entry of a container as its list names it. */
interface Child {
  readonly name: string;
  readonly kind: string;
  /** Whether it is a folder the walk enters. */
  readonly isFolder: boolean;
  /** Whether a path of the tree can hold its name; one it cannot is counted as left out. */
  readonly isShown: boolean;
}

function childOf(child: unknown, parent: readonly string[]): Child | undefined {
  if (!isObject(child)) throw noEntry();
  const { id, path, type, containerType, datasetType } = child;
  if (!Array.isArray(path) || !sameNames(path.slice(0, -1).map(String), parent)) throw noEntry();
  const name: unknown = path.at(-1);
  if (typeof name !== "string") throw noEntry();
  const isShown = isName(name);
  const entry = (kind: string, isFolder = false): Child => ({ name, kind, isFolder, isShown });
  if (type === "FILE") return entry("file");
  if (type === "DATASET") return entry(datasetType === "VIRTUAL" ? "view" : "table");
  if (type !== "CONTAINER") return undefined;
  if (containerType === "FUNCTION") return entry("function");
  if (containerType !== "FOLDER") return undefined;
  const isStored = typeof id === "string" && id.startsWith("dremio:");
  return isStored ? { ...entry("file"), name: `${name}/` } : entry("folder", true);
}

/** The entries of the container `names` leads to; `asks` is told of each request, and may end the reading. */
async function childrenOf(
  scope: TreeScope,
  names: readonly string[],
  most: number,
  tooMany: string,
  asks: () => void = () => {},
): Promise<readonly Child[]> {
  const children: Child[] = [];
  const seen = new Set<string>();
  let token: string | undefined;
  let listed = 0;
  for (let empty = 0; empty < MAX_EMPTY_PAGES;) {
    asks();
    const query = { maxChildren: String(PAGE_SIZE), ...(token === undefined ? {} : { pageToken: token }) };
    // oxlint-disable-next-line no-await-in-loop -- each page goes on from the token the one before it answered.
    const { children: page = [], nextPageToken: next } = await readEntry(scope, names, query);
    if (!Array.isArray(page)) throw noEntry();
    listed += page.length;
    if (listed > most) throw new DremioError("query", tooMany);
    for (const each of page) {
      const child = childOf(each, names);
      if (child !== undefined) children.push(child);
    }
    if (next === undefined || next === null || next === "") return children;
    if (typeof next !== "string" || !PAGE_TOKEN.test(next)) throw noEntry();
    // A server that hands a page on again would be read without end.
    if (seen.has(next)) break;
    seen.add(next);
    token = next;
    empty = page.length === 0 ? empty + 1 : 0;
  }
  throw new DremioError("query", NO_ENTRIES);
}

/**
 * Whether `error` closes one entry and says nothing of the others: it is not shown, or no address can hold its name.
 * Of all that a read of an entry can fail with, only such a name is refused before anything is sent (operations.ts).
 */
function isClosed(error: unknown): boolean {
  return isNotShown(error) || (error instanceof DremioError && error.kind === "refused-before-send");
}

/**
 * Whether an address was too long with the token beside it. The same one can be taken a moment later, since the server
 * takes a little more on a connection it has used before, so this leaves an entry out only where that is told.
 */
function isTooLong(error: unknown): boolean {
  return error instanceof DremioError && (error.facts.status === 414 || error.facts.status === 431);
}

/** Whether Dremio says itself that it cannot read an entry, which is so of that one: a file system may refuse it. */
function isUnreadable(error: unknown): boolean {
  return error instanceof DremioError && error.facts.status === 500 && error.facts.inItsWords === true;
}

/** What `work` answers for each of `items`, `AT_ONCE` of them at a time, in their order. */
async function eachOf<Item, Result>(
  items: readonly Item[],
  work: (item: Item) => Promise<Result>,
): Promise<readonly Result[]> {
  const results: Result[] = [];
  for (let at = 0; at < items.length; at += AT_ONCE) {
    // oxlint-disable-next-line no-await-in-loop -- a few at a time, so a walk does not take every socket.
    results.push(...(await Promise.all(items.slice(at, at + AT_ONCE).map(work))));
  }
  return results;
}

/** The entries of the top level, each with its name. */
export async function readTop({ send }: TreeScope): Promise<readonly JsonObject[]> {
  const { body } = await send({ operation: "top" });
  const { data } = body;
  if (!Array.isArray(data)) throw noEntry();
  const isEntry = (entry: unknown): boolean =>
    isObject(entry) && Array.isArray(entry.path) && typeof entry.path[0] === "string";
  if (!data.every(isEntry)) throw noEntry();
  return data as readonly JsonObject[];
}

const OUTER_TYPES: ReadonlySet<unknown> = new Set(["SPACE", "SOURCE", "HOME", "FOLDER"]);

async function outerContainers(scope: TreeScope): Promise<readonly Container[]> {
  const names: string[] = [];
  for (const { path, type, containerType } of await readTop(scope)) {
    const [name, ...rest] = path as readonly unknown[];
    if (type === "CONTAINER" && OUTER_TYPES.has(containerType) && rest.length === 0 && isName(name)) names.push(name);
  }
  if (names.length > MAX_OUTER) throw new DremioError("query", TOO_MANY_OUTER);
  const context = scope.context?.slice(0, 1) ?? [];
  return names
    .map((name): Container => {
      const container = { path: [name], name, level: 0 };
      return sameNames(context, [name]) ? { ...container, isSessionDefault: true } : container;
    })
    .sort(byName);
}

/** Every folder below `outer`, read in breadth, and the place of what is in none. */
async function foldersOf(scope: TreeScope, outer: string): Promise<readonly Container[]> {
  const found: (readonly string[])[] = [];
  let requests = 0;
  let isDirect = false;
  const asks = (): void => {
    requests += 1;
    if (requests > MAX_REQUESTS) throw new DremioError("query", TOO_MANY_REQUESTS);
  };
  const foldersIn = async (names: readonly string[]): Promise<readonly (readonly string[])[]> => {
    try {
      const children = await childrenOf(scope, names, Number.POSITIVE_INFINITY, "", asks);
      const folders = children.filter(({ isFolder, isShown }) => isFolder && isShown);
      if (names.length === 1) isDirect = folders.length === 0 || children.some(({ isFolder }) => !isFolder);
      return folders.map(({ name }) => names.concat(name));
    } catch (error) {
      // A folder this user or Dremio may not open, or whose name no address can hold, leaves the others in the tree.
      if (names.length > 1 && (isClosed(error) || isUnreadable(error))) return [];
      throw error instanceof DremioError && error.facts.status === 403
        ? new DremioError("permission", NOT_SHOWN)
        : error;
    }
  };
  let level: readonly (readonly string[])[] = [[outer]];
  while (level.length > 0) {
    // oxlint-disable-next-line no-await-in-loop -- the folders of one depth are known only once the ones above are read.
    level = (await eachOf(level, foldersIn)).flat().filter((names) => names.length <= MAX_PARTS + 1);
    found.push(...level);
    if (found.length > MAX_FOLDERS) throw new DremioError("query", TOO_MANY_FOLDERS);
  }
  if (isDirect) found.push([outer]);
  return found
    .map((names): Container => {
      const inner = names.slice(1);
      const container =
        inner.length === 0
          ? { path: [outer, NO_FOLDER], name: NO_FOLDER, level: 1 }
          : { path: [outer, spelled(inner)], name: shownNames(inner), level: 1 };
      const isDefault = scope.context !== undefined && sameNames(scope.context, names);
      return isDefault ? { ...container, isSessionDefault: true } : container;
    })
    .sort(byName);
}

export function listContainers(scope: TreeScope, parent: readonly string[] = []): Promise<readonly Container[]> {
  const [outer, ...rest] = parent;
  if (outer === undefined) return outerContainers(scope);
  if (rest.length > 0) throw refusedBeforeSend(NO_FOLDERS_BELOW);
  return foldersOf(scope, outer);
}

const KINDS: readonly string[] = ["table", "view", "function", "file"];

/** The entries of one kind: those the tree lists, and how many it cannot. */
function ofKind(
  children: readonly Child[],
  kind: string,
): { readonly listed: readonly Child[]; readonly left: number } {
  const all = children.filter((child) => child.kind === kind);
  const listed = all.filter(({ isShown }) => isShown);
  return { listed, left: all.length - listed.length };
}

function countOf(children: readonly Child[], kind: string): KindCount {
  const { listed, left } = ofKind(children, kind);
  if (left === 0) return { count: listed.length };
  // Studio writes this behind "counted from".
  return { count: listed.length, sampledFrom: `the names the tree can hold; ${leftOut(left)}` };
}

export async function countObjects(
  scope: TreeScope,
  container: readonly string[],
): Promise<Readonly<Record<string, KindCount>>> {
  const names = namesTo(container);
  try {
    const children = await childrenOf(scope, names, MAX_OBJECTS, TOO_MANY_OBJECTS);
    return Object.fromEntries(KINDS.map((kind) => [kind, countOf(children, kind)]));
  } catch (error) {
    if (!(error instanceof DremioError) || !(isNotShown(error) || isUnreadable(error) || error.kind === "query"))
      throw error;
    const unavailable = isNotShown(error) ? NOT_SHOWN : error.message;
    return Object.fromEntries(KINDS.map((kind) => [kind, { unavailable }]));
  }
}

async function objectsOf(
  scope: TreeScope,
  container: readonly string[],
  kind: string,
): Promise<{ readonly objects: readonly DatabaseObject[]; readonly left: number }> {
  const children = await childrenOf(scope, namesTo(container), MAX_OBJECTS, TOO_MANY_OBJECTS);
  const place = container[1] === NO_FOLDER ? container.slice(0, 1) : container;
  const { listed, left } = ofKind(children, kind);
  return { objects: listed.map(({ name }) => ({ path: [...place, name], name, kind })).sort(byName), left };
}

export async function listObjects(
  scope: TreeScope,
  container: readonly string[],
  kind: string,
): Promise<readonly DatabaseObject[]> {
  return (await objectsOf(scope, container, kind)).objects;
}

/** What Dremio says of the one object `path` names, without what stands in it. */
export function describeObject(scope: TreeScope, path: readonly string[]): Promise<JsonObject> {
  return readEntry(scope, namesToObject(path), { exclude: "children" });
}

/** The columns of an entry in their order. Dremio states no key, no index and no nullability here. */
function detailOf(path: readonly string[], { fields = [] }: JsonObject): ObjectDetail {
  if (!Array.isArray(fields)) throw noEntry();
  if (fields.length > MAX_COLUMNS) throw new DremioError("byte-budget-refusal", TOO_MANY_COLUMNS);
  return {
    path,
    columns: (fields as readonly unknown[]).map((field): ColumnSchema => {
      if (!isObject(field) || typeof field.name !== "string" || field.name === "") throw noEntry();
      return { name: field.name, type: typeText(field.type), nullable: true, isPrimary: false };
    }),
    indexes: [],
    foreignKeys: [],
  };
}

export async function describeOne(scope: TreeScope, path: readonly string[]): Promise<ObjectDetail> {
  return detailOf(path, await describeObject(scope, path));
}

/** The relations of one kind with their columns, each asked for by itself, since a list holds none. */
export async function describeAll(
  scope: TreeScope,
  container: readonly string[],
  kind: string,
  limit = MAX_DESCRIBED,
): Promise<ObjectDetailBatch> {
  const { objects, left } = await objectsOf(scope, container, kind);
  const asked = objects.slice(0, Math.min(limit, MAX_DESCRIBED));
  const described = await eachOf(asked, async ({ path }) => {
    try {
      return await describeOne(scope, path);
    } catch (error) {
      if (isClosed(error) || isTooLong(error)) return undefined;
      throw error;
    }
  });
  const details = described.filter((detail) => detail !== undefined);
  const total = objects.length + left;
  if (details.length === total) return { details };
  const reason = `${many(details.length)} of ${many(total)} are described: at most ${MAX_DESCRIBED} are read at once, and one Dremio does not show to this user, or whose name no address or no path of the tree can hold, is left out.`;
  return { details, truncated: { limit: details.length, reason } };
}
