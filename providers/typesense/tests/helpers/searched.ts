/** A search of the editor over a model of a collection, answered as the server answers each of its windows. */
import { isRawNumber, type JsonObject, parseExact } from "../../src/answer";
import type { Answer, Send } from "../../src/client";
import { TypesenseError } from "../../src/errors";
import type { TypesenseRequest } from "../../src/routes";
import type { Model } from "./model";

export interface SearchedOptions {
  /** What a document holds beside its id, and what is said of its hit beside that. */
  readonly holds?: (id: string) => object;
  readonly says?: (id: string, place: number) => object;
  /** The most characters of an answer, above which it is refused as one that is too large. */
  readonly mostCharacters?: number;
  /** The most hits it gives to one search. */
  readonly pageOf?: number;
}

export interface Searched {
  readonly send: Send;
  readonly requests: TypesenseRequest[];
  /** The windows of each request so far, by their offset and limit. */
  windows(): (readonly (readonly [offset: number, limit: number])[])[];
  /** What the next requests wait for. */
  gate: Promise<unknown>;
}

const numberOf = (value: unknown): number => (isRawNumber(value) ? Number(value.rawJSON) : (value as number));

export function searched(model: Model, options: SearchedOptions = {}): Searched {
  const { holds = () => ({}), says = () => ({}), mostCharacters = Number.POSITIVE_INFINITY, pageOf = 250 } = options;
  const requests: TypesenseRequest[] = [];
  const windowsOf = ({ body = "" }: TypesenseRequest) =>
    (parseExact(body) as { searches: JsonObject[] }).searches.map(({ offset, limit }) => ({
      offset: numberOf(offset),
      limit: numberOf(limit),
    }));
  const searchedModel: Searched = {
    requests,
    gate: Promise.resolve(),
    windows: () => requests.map((each) => windowsOf(each).map(({ offset, limit }) => [offset, limit] as const)),
    async send(request): Promise<Answer> {
      requests.push(request);
      await searchedModel.gate;
      const windows = windowsOf(request);
      if (windows.some(({ limit }) => limit > pageOf)) {
        const cause = { is: "page-too-large", most: pageOf } as const;
        throw new TypesenseError("query", `Only upto ${pageOf} hits can be fetched per page.`, cause);
      }
      const { found } = await model.ask(windows, false);
      const results = found.map(({ hits, found: count, cut }, nth) => ({
        found: count,
        search_cutoff: cut,
        hits: hits.map(({ document, curated }, at) => ({
          document: { ...document, ...holds(document.id as string) },
          ...(curated ? { curated } : {}),
          ...says(document.id as string, (windows[nth]?.offset ?? 0) + at),
        })),
      }));
      const text = JSON.stringify({ results });
      if (text.length > Math.min(mostCharacters, (request.maxMib ?? 32) * 1_048_576)) {
        throw new TypesenseError("byte-budget-refusal", "too large");
      }
      return { body: parseExact(text), bytes: text.length, weight: text.length };
    },
  };
  return searchedModel;
}
