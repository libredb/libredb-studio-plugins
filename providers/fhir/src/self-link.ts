/**
 * The comparison after an answer: a server says in the `self` link which parameters it used, so a filter that is missing
 * there was passed over, and the answer holds more than was asked for.
 *
 * The names alone are compared. A server may write a value in another form, and what the text says of the answer
 * itself, such as its length, under another name.
 */
import { listOf, memberOf, textOf } from "./answer";
import { FhirError } from "./errors";
import { shownName } from "./shown";

/** The address of the link `relation` of a Bundle, where it states one. */
export function linkOf(bundle: unknown, relation: string): string | undefined {
  return textOf(
    listOf(bundle, "link").find((each) => memberOf(each, "relation") === relation),
    "url",
  );
}

/** Refuses an answer whose `self` link names parameters, and one of `filters` less often than the text does. */
export function checkUsed(bundle: unknown, filters: readonly string[]): void {
  const self = linkOf(bundle, "self") ?? "";
  const used = [...new URLSearchParams(self.includes("?") ? self.slice(self.indexOf("?") + 1) : "").keys()];
  if (used.length === 0) return;
  const left = new Map<string, number>();
  for (const name of used) left.set(name, (left.get(name) ?? 0) + 1);
  for (const name of filters) {
    const times = left.get(name) ?? 0;
    if (times === 0) {
      throw new FhirError(
        "query",
        `The server did not use this filter: ${shownName(name)}. Its answer is not shown, since it holds more than was asked for.`,
      );
    }
    left.set(name, times - 1);
  }
}
