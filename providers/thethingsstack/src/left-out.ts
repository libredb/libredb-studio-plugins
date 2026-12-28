/**
 * What a user is told of the members the drop of keys took out of an answer (secrets.ts). An attribute a user named
 * `token` is lost to it although it may be no key, so a read warns of it and a source document has a part that says it.
 */
import type { Surface } from "./surface";

/** The most names one sentence writes, and the most characters of one of them. */
const MAX_NAMES = 20;
const MAX_NAME_LENGTH = 40;

/** A surface that also collects the names its answers lost, over every request a call sends through it. */
export function collecting(surface: Surface): { readonly surface: Surface; readonly names: ReadonlySet<string> } {
  const names = new Set<string>();
  const { client } = surface;
  return {
    names,
    surface: {
      ...surface,
      client: {
        ...client,
        async read(...request) {
          const answer = await client.read(...request);
          for (const name of answer.dropped) names.add(name);
          return answer;
        },
      },
    },
  };
}

/** The sentence for these names, or undefined for none. */
export function leftOutSentence(names: Iterable<string>): string | undefined {
  const all = [...names].toSorted();
  if (all.length === 0) return undefined;
  const written = all
    .slice(0, MAX_NAMES)
    .map((name) => (name.length > MAX_NAME_LENGTH ? `${name.slice(0, MAX_NAME_LENGTH)}...` : name));
  const rest = all.length - written.length;
  const list = `${written.join(", ")}${rest > 0 ? ` and ${rest} more` : ""}`;
  return `Left out, because members with these names can hold keys: ${list}.`;
}
