/**
 * The names under a prefix, behind one that was already told. Consul answers all of them at once and has no pages, so
 * each part lists them again and goes on behind the last name it told. A name that stays is neither missed nor told
 * twice so, whatever others come and go meanwhile.
 */
import { textsIn } from "./answers";
import type { Send, Whole } from "./client";
import { notConsul } from "./errors";
import { compareNames } from "./keys";

export interface NamesAsked {
  readonly prefix: string;
  /** Each name ends behind the first one of it that follows the prefix; absent for whole names. */
  readonly separator?: string | undefined;
  readonly after?: string | undefined;
  readonly stale?: boolean | undefined;
}

export interface Names {
  readonly names: readonly string[];
  /** Whether others follow the last of them. */
  readonly more: boolean;
  readonly whole: Whole;
}

/**
 * `names` in the order of their bytes, each once. The server sends them so, except where the name of a key is no text:
 * then it writes another character in the place of its bytes, which stands elsewhere in that order.
 */
function inOrder(names: readonly string[]): readonly string[] {
  const ascends = names.every((name, at) => at === 0 || compareNames(names[at - 1] as string, name) < 0);
  return ascends ? names : [...new Set(names)].sort(compareNames);
}

/** The place of the first of `names` behind `after`. */
function placeBehind(names: readonly string[], after: string): number {
  let [from, to] = [0, names.length];
  while (from < to) {
    const middle = (from + to) >>> 1;
    if (compareNames(names[middle] as string, after) <= 0) from = middle + 1;
    else to = middle;
  }
  return from;
}

/** At most `most` of the names, which has to be 1 or more. */
export async function namesBehind(
  send: Send,
  { prefix, separator, after, stale = false }: NamesAsked,
  most: number,
): Promise<Names> {
  const { body, whole } = await send({
    name: "names",
    prefix,
    stale,
    ...(separator === undefined ? {} : { separator }),
  });
  const listed = textsIn(body);
  if (!listed.every((name) => name.startsWith(prefix))) throw notConsul();
  const names = inOrder(listed);
  const from = after === undefined ? 0 : placeBehind(names, after);
  return { names: names.slice(from, from + most), more: from + most < names.length, whole };
}
