/**
 * What is said beside a result. The server names the shards and the addresses a partial answer is missing, and no
 * sentence here repeats them.
 */
export const PARTIAL =
  "The answer is partial: the server stopped the search at its time limit, or a shard did not answer.";
export const KEY_NOT_READ = "Highlighting is not shown, because the collection's unique key could not be read.";

/** What a request with a limit leaves out, or undefined where it shows the last match. */
export function moreMatch(numFound: unknown, offset: number, shown: number): string | undefined {
  if (typeof numFound !== "number" || numFound <= offset + shown) return undefined;
  const count = `${numFound.toLocaleString("en-US")} ${numFound === 1 ? "document matches" : "documents match"}`;
  return `${count}, and this shows ${shown.toLocaleString("en-US")}. Leave limit out to page through them.`;
}

export function unseen(collection: string): string {
  return `Accepted, and not seen by a search until a commit. Add "commit": true, or run {"commit": {"collection": "${collection}"}}.`;
}

export function keyNotNamed(key: string): string {
  return `Highlighting is joined by ${key}: name it in fields too.`;
}
