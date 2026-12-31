/**
 * A search for hits, part by part: each part is a search of its own, which ranks the matches as they are then. How many
 * match is an estimate of the server's, and an index answers no more hits to one search than its `maxTotalHits`.
 */
import { figureOf, memberOf } from "./answer";
import type { Send } from "./client";
import { permitted } from "./errors";
import { boundOf, type Reader } from "./pages";
import type { ReadRequest } from "./request";
import { documentsIn } from "./rows";

/** What an index answers to one search unless its settings say otherwise. */
const USUAL_MOST = 1_000;

const count = (value: number): string => value.toLocaleString("en-US");

/** The hits of one search, and what is known of those it does not answer. */
export interface Hits {
  readonly reader: Reader;
  /** What is said beside the hits, once the first part of them is read. */
  notices(): readonly string[];
}

/** The most hits the index answers to one search, or undefined where this key may not read it. */
async function mostHits(send: Send, index: string): Promise<number | undefined> {
  const answer = await permitted(send({ route: "pagination", index }));
  return figureOf(memberOf(answer?.body, "maxTotalHits"));
}

/** What reads the hits from row `from` of the result on. */
export function hitsOf(send: Send, request: ReadRequest, from: number): Hits {
  const { index, body, limit, offset } = request;
  let row = from;
  let ended = false;
  /** What the first part said: the estimate, and the most hits where it was asked for. */
  let first: { readonly estimate: number | undefined; readonly most: number | undefined } | undefined;

  const isCut = (): boolean => first?.estimate !== undefined && first.estimate >= (first.most ?? USUAL_MOST);

  const reader: Reader = {
    async next(asked) {
      const search = send({
        route: "search",
        index,
        body: JSON.stringify({ ...body, offset: offset + row, limit: asked }),
        remedy: "Name the fields to read in attributesToRetrieve.",
        ...boundOf(asked),
      });
      const [answer, most] = await Promise.all([
        search,
        first === undefined && from === 0 ? mostHits(send, index) : undefined,
      ]);
      const rows = documentsIn(answer.body, "hits", asked);
      first ??= { estimate: figureOf(memberOf(answer.body, "estimatedTotalHits")), most };
      row += rows.length;
      ended = rows.length < asked;
      return { rows, weight: answer.weight };
    },
    get ended() {
      return ended;
    },
    get whole() {
      return !isCut();
    },
    weight: 0,
    onward: () => reader,
  };

  return {
    reader,
    notices() {
      const { estimate = 0, most } = first ?? {};
      if (from > 0 || estimate === 0) return [];
      if (isCut()) {
        return most === undefined
          ? [`About ${count(estimate)} documents match, and an index may answer no more than its maxTotalHits.`]
          : [
              `This index answers no more than ${count(most)} hits to one search (maxTotalHits), and more may match. Narrow the search, or read with documents and a filter.`,
            ];
      }
      const shown = limit === undefined ? estimate : Math.min(limit, estimate);
      if (offset === 0 && shown >= estimate) return [];
      return [estimate === 1 ? "About 1 document matches." : `About ${count(estimate)} documents match.`];
    },
  };
}
