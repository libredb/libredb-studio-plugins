/**
 * The namespaces of a catalog with those inside them. The protocol lists one level at a time, so each namespace is asked
 * for what is below it, a few at once. A catalog that would take too many requests is shown by its first level alone.
 */
import type { Container } from "@libredb/provider-sdk/calls";
import { namespacesIn } from "./answers";
import type { Client, Send } from "./client";
import { IcebergError, isOfOneAnswer } from "./errors";
import { listed, MAX_NAMES } from "./listed";
import { compareNames, isName, MAX_PARTS, spelled } from "./names";

/** The most requests of one walk. */
const MAX_REQUESTS = 500;
/** How many namespaces are asked for at once. */
const AT_ONCE = 4;
/** The most namespaces of a first level that is walked: its own request is one of them. */
export const MAX_WALKED = MAX_REQUESTS - 1;

const MAX_TEXT = MAX_NAMES.toLocaleString("en-US");
const TOO_MANY_REQUESTS = `The namespaces of this catalog take more than ${MAX_REQUESTS} requests to list, more than the tree sends. Set Namespace in the connection, or use list in the editor.`;
const TOO_MANY = `This catalog has more than ${MAX_TEXT} namespaces, more than the tree lists. Set Namespace in the connection, or use list in the editor.`;

type Name = readonly string[];

/**
 * The namespaces one level below `parent`, or the first ones. A catalog may answer those of every depth, and only the
 * ones whose names go on from the parent's by one are of this level.
 */
export async function namespacesBelow(send: Send, parent: Name | undefined) {
  const around = parent ?? [];
  const { names, whole } = await listed(
    send,
    (page) => ({ name: "namespaces", ...(parent === undefined ? {} : { parent }), ...page }),
    namespacesIn,
  );
  const isBelow = (name: Name): boolean =>
    name.length === around.length + 1 && around.every((part, at) => part === name[at]);
  return { names: names.filter(isBelow), whole };
}

/** Whether the tree can hold a namespace and ask for it. */
const isShown = (name: Name, { canAsk }: Pick<Client, "canAsk">): boolean =>
  name.length <= MAX_PARTS && name.every(isName) && canAsk({ name: "namespace", namespace: name });

export interface WalkInput {
  readonly send: Send;
  readonly canAsk: Client["canAsk"];
  /** The namespace the tree begins with, or undefined for the first level. */
  readonly namespace: Name | undefined;
}

export async function walk({ send, canAsk, namespace }: WalkInput): Promise<readonly Container[]> {
  let left = MAX_REQUESTS;
  const counted: Send = (request) => {
    left -= 1;
    if (left < 0) throw new IcebergError("query", TOO_MANY_REQUESTS);
    return send(request);
  };
  const below = async (parent: Name | undefined): Promise<readonly Name[]> => {
    const { names, whole } = await namespacesBelow(counted, parent);
    if (!whole) throw new IcebergError("query", TOO_MANY);
    return names.filter((name) => isShown(name, { canAsk }));
  };
  const belowOrNone = async (parent: Name): Promise<readonly Name[]> => {
    try {
      return await below(parent);
    } catch (error) {
      // One that may not be read, or is gone since it was listed, leaves the others in the tree.
      if (isOfOneAnswer(error)) return [];
      throw error;
    }
  };

  let level: readonly Name[] = namespace === undefined ? await below(undefined) : [namespace];
  const found: Name[] = [...level];
  // Each of these would take a request, and there are too many of them.
  if (level.length > MAX_WALKED) level = [];
  while (level.length > 0) {
    if (level.length > left) throw new IcebergError("query", TOO_MANY_REQUESTS);
    const next: Name[] = [];
    for (let at = 0; at < level.length; at += AT_ONCE) {
      // oxlint-disable-next-line no-await-in-loop -- a few at a time, so a walk leaves sockets to the other calls.
      next.push(...(await Promise.all(level.slice(at, at + AT_ONCE).map(belowOrNone))).flat());
    }
    found.push(...next);
    if (found.length > MAX_NAMES) throw new IcebergError("query", TOO_MANY);
    level = next;
  }
  const first = namespace === undefined ? undefined : spelled(namespace);
  return found
    .map(spelled)
    .sort(compareNames)
    .map((name) => {
      const container = { path: [name], name, level: 0 };
      return name === first || found.length === 1 ? { ...container, isSessionDefault: true } : container;
    });
}
