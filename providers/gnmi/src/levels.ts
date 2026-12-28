/**
 * One level of the tree: the children of a node.
 *
 * Targets differ in how a level can be read, and the difference is stated, not hidden: the overview names the way in
 * use. A target that serves Get with a wildcard and the Depth extension answers a level alone. One that does not says
 * so with UNIMPLEMENTED, INVALID_ARGUMENT or NOT_FOUND, or answers nothing, and its level is then read with Subscribe
 * ONCE of the node and cut to one level here. Every other failure is raised: a refused credential, a lost connection or
 * a target out of room is not a difference of form, and a second request would only bury it.
 */
import { CUTS, READ_MS } from "./constants";
import type { GnmiAnswer } from "./grpc-client";
import { childOf, type Path, type PathElement, requestPath, startsWithPath } from "./paths";
import { type GnmiSession, MAY_BE_HIDDEN, readFailure, type StepTime, stepTime, takesOnce } from "./session";
import { isObject } from "./values";

export interface LevelName {
  readonly element: PathElement;
  /** Whether the node holds nodes of its own. */
  readonly folder: boolean;
  /** The element as a path writes it, with nothing encoded: what the level is ordered and paged by. */
  readonly text: string;
}

export interface Level {
  /** In UTF-8 byte order of their texts, each once. */
  readonly names: readonly LevelName[];
  /** The list entries left out because their key is key material. */
  readonly unnamed: number;
  /** Why names are missing, when the answer was cut or broke off, and what part of the tree the names are from. */
  readonly incomplete?: { readonly reason: string; readonly part: string };
}

/** Why entries of a level are missing by their keys. */
export const UNNAMED =
  "An entry is left out when its key is key material, such as a password or a shared secret, because its name would show it.";

/** Why a level has no name at all. */
export function emptyReason(level: Level): string {
  return level.unnamed > 0 ? UNNAMED : MAY_BE_HIDDEN;
}

const EVERY_CHILD: PathElement = { name: "*", key: {} };

export function elementText(element: PathElement): string {
  return requestPath([element]).slice(1);
}

function levelIn(answer: GnmiAnswer, parent: Path): Level {
  let unnamed = 0;
  const found = new Map<string, LevelName>();
  const add = (child: PathElement, folder: boolean): void => {
    const element = childOf(parent, child);
    const text = elementText(element);
    // Equal names are a list without keys: one name, a folder when any of them is.
    found.set(text, { element, text, folder: folder || found.get(text)?.folder === true });
  };
  for (const { path, value, withheldMembers, unnamed: hidesEntry } of answer.updates) {
    if (!startsWithPath(path, parent)) continue;
    const child = path[parent.length];
    if (child !== undefined) {
      add(child, path.length > parent.length + 1 || isObject(value?.json) || hidesEntry === true);
    } else if (hidesEntry === true) unnamed++;
    else if (isObject(value?.json)) {
      // A list in here is known by its member's name alone, since JSON does not say which members are its keys.
      for (const [name, member] of Object.entries(value.json)) add({ name, key: {} }, isObject(member));
      // Only the value is secret, so the name stays, as it does where a target answers each child by its own path.
      for (const name of withheldMembers ?? []) add({ name, key: {} }, false);
    }
  }
  const ordered = [...found.values()].map((name) => ({ name, bytes: Buffer.from(name.text, "utf8") }));
  const names = ordered.sort((a, b) => Buffer.compare(a.bytes, b.bytes)).map(({ name }) => name);
  const incomplete = incompleteReason(answer);
  return { names, unnamed, ...(incomplete === undefined ? {} : { incomplete }) };
}

function incompleteReason(answer: GnmiAnswer): Level["incomplete"] {
  if (answer.cut !== undefined) {
    const { text } = CUTS[answer.cut];
    return {
      reason: `The target sent more than ${text} for this level, so some names are missing. Open a deeper folder or read a narrower path.`,
      part: `the first ${text} of the tree`,
    };
  }
  return answer.synced
    ? undefined
    : {
        reason: "The target ended its answer without saying it was complete, so names may be missing.",
        part: "the part of the tree the target sent before it ended its answer",
      };
}

/** The level by Get, or undefined where the target's answer says to read it with Subscribe. */
async function levelByGet(session: GnmiSession, parent: Path, time: StepTime): Promise<Level | undefined> {
  const paths = [[...parent, EVERY_CHILD]];
  const { encoding, options } = session;
  try {
    const answer = await session.client.get(
      { paths, origin: options.pathOrigin, encoding, type: "ALL", depth: 1 },
      time,
    );
    const level = levelIn(answer, parent);
    if (level.names.length === 0 && level.unnamed === 0) return undefined;
    session.levelWay = "Get";
    return level;
  } catch (error) {
    if (!takesOnce(error, session)) throw readFailure(error, session, paths, time);
    return undefined;
  }
}

/** The children of `parent`; no name at all is an answer the caller words as one that proves nothing. */
export async function readLevel(
  session: GnmiSession,
  parent: Path,
  ctx: Parameters<typeof stepTime>[0],
): Promise<Level> {
  // Both ways share one bound, so a level never takes twice as long as a read may.
  const time = stepTime(ctx, READ_MS);
  const level = session.getMissing ? undefined : await levelByGet(session, parent, time);
  if (level !== undefined) return level;
  const { encoding, options } = session;
  try {
    const answer = await session.client.once({ paths: [parent], origin: options.pathOrigin, encoding }, time);
    session.levelWay = "Subscribe ONCE";
    return levelIn(answer, parent);
  } catch (error) {
    throw readFailure(error, session, [parent], time);
  }
}
