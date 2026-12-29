/**
 * The rules of a node's path, as the server states them. The package looks at the form itself, since a server answers
 * some wrong forms as another path: "no node" for a slash at the end, and the root for an empty one.
 */

/** The most bytes of a path. */
const MAX_PATH = 8_192;

/**
 * A character no name may hold: a control character, a surrogate or one for private use, or one of the last sixteen of
 * a plane of sixteen bits.
 */
const REFUSED = /[\u0000-\u001f\u007f-\u009f\ud800-\uf8ff\ufff0-\uffff]/;

export const EMPTY_PART = "A path has no empty part.";

/** What is wrong with `path`, as the end of a sentence before "Nothing was sent.", or undefined. */
export function pathRefusal(path: string): string | undefined {
  if (!path.startsWith("/")) return "A path begins with /.";
  if (Buffer.byteLength(path, "utf8") > MAX_PATH) return "A path takes at most 8,192 bytes.";
  if (REFUSED.test(path)) return "The path holds a character ZooKeeper does not take.";
  if (path === "/") return undefined;
  if (path.endsWith("/")) return "A path has no / at its end.";
  const parts = path.slice(1).split("/");
  if (parts.includes("")) return EMPTY_PART;
  if (parts.includes(".") || parts.includes("..")) return "A path has no part . or .. in it.";
  return undefined;
}

/** The path of the child `name` of the node `parent`. */
export function childOf(parent: string, name: string): string {
  return parent === "/" ? `/${name}` : `${parent}/${name}`;
}

export function parentOf(path: string): string {
  return path.slice(0, path.lastIndexOf("/")) || "/";
}
