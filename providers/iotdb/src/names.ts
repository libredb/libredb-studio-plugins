/**
 * The names of both models: a path of the tree read into its nodes and written from them, and a name or a value of the
 * table model as a statement holds it.
 *
 * A path is written in one spelling whatever the server's was: a node of ASCII letters, digits and `_` that starts with
 * no digit stands as it is, and any other in backticks. The server leaves a few more bare, which the editor's grammar
 * would not read as one word.
 */
import { refusedBeforeSend } from "./errors";

const BARE = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** The words that are no node below the first one unless they are quoted. */
const RESERVED = /^(?:root|time|timestamp)$/i;
/**
 * A node of the server's spelling: a word of any letters and of any sign from U+2E80 to U+9FFF, which it leaves bare as
 * well, or a text in backticks with a backtick doubled.
 */
const NODE = /(?:`((?:[^`]|``)*)`|([\p{L}\p{N}_\u2e80-\u9fff]+))(\.|$)/uy;
/** The longest text read as a path; the server takes no longer one either. */
const MAX_PATH = 65_536;

/** The nodes of a path that begins with `root`, or undefined for any other text, one with a wildcard among them. */
export function parsePath(text: string): readonly string[] | undefined {
  if (text.length > MAX_PATH) return undefined;
  const nodes: string[] = [];
  NODE.lastIndex = 0;
  for (let more = true; more;) {
    const found = NODE.exec(text);
    if (found === null) return undefined;
    const [, quoted, bare, end] = found;
    const node = quoted === undefined ? bare! : quoted.replaceAll("``", "`");
    if (!isNode(node)) return undefined;
    nodes.push(node);
    more = end === ".";
  }
  return NODE.lastIndex === text.length && nodes[0] === "root" ? nodes : undefined;
}

/** Whether a node can stand in a statement: it is not empty and holds no control character, such as a line break. */
function isNode(node: string): boolean {
  return node !== "" && !/\p{Cc}/u.test(node);
}

/** A path of nodes in the package's spelling. The first one is `root`, which the server takes without quotes alone. */
export function spellPath(nodes: readonly string[]): string {
  return nodes
    .map((node, at) => {
      if (!isNode(node)) throw refusedBeforeSend("A node of a path has no control character. Nothing was sent.");
      const isBare = BARE.test(node) && (at === 0 || !RESERVED.test(node));
      return isBare ? node : `\`${node.replaceAll("`", "``")}\``;
    })
    .join(".");
}

/** Whether the server could have a database or a table of this name. */
export function isName(name: unknown): name is string {
  return typeof name === "string" && name !== "" && !name.includes("\0");
}

function checked(name: string): string {
  if (!isName(name)) throw refusedBeforeSend("A name is not empty and holds no NUL. Nothing was sent.");
  return name;
}

/** A name of the table model in double quotes, one in it doubled. */
export function quotedName(name: string): string {
  return `"${checked(name).replaceAll('"', '""')}"`;
}

/** A name as a value, a quote in it doubled. */
export function nameValue(name: string): string {
  return `'${checked(name).replaceAll("'", "''")}'`;
}
