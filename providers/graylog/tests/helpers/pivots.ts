/** Figures as Graylog answers them, and a request for some. */
import type { ResultSource } from "@libredb/provider-sdk/calls";
import { type GraylogRequest, readRequest, type RequestOf } from "../../src/request";
import { searchAnswer, searchOf } from "./scripted";
import type { ApiRequest } from "../../src/routes";

/** What the server writes for a field that is not there, and between two values. */
export const EMPTY = "(Empty Value)";
export const SPLIT = "\u2e31";

export const NOW = 1798754645000;
/** The text as the editor sends it, which has to be one over figures. */
export function figuresOf<F extends "groups" | "steps">(form: F, text: string): RequestOf<F> {
  const request = readRequest(text, NOW) as GraylogRequest;
  if (request.form !== form) throw new Error(`The text is one over ${request.form ?? "nothing"}`);
  return request as RequestOf<F>;
}

/** A row of an answer, with its values by the id they were asked for under. */
export const leaf = (key: readonly string[], values: Readonly<Record<string, unknown>>) => ({
  key,
  values: Object.entries(values).map(([id, value]) => ({ key: [id], value, rollup: true, source: "row-leaf" })),
  source: "leaf",
});

/** A search that answers `rows`, or leaves them out. */
export const pivot = (rows?: readonly object[]) => (request: ApiRequest) =>
  searchAnswer(request, { ...(rows === undefined ? {} : { rows }), total: 0 });

/** The most groups a request asked for. */
export function askedGroups(request: ApiRequest): unknown {
  const { type } = searchOf(request);
  return (type.row_groups as readonly { readonly type: string; readonly limit?: number }[]).find(
    (each) => each.type === "values",
  )?.limit;
}

/** The whole table of a result. */
export async function tableOf(source: ResultSource) {
  const { rows } = await source.next({ maxRows: 1_000_000, maxBytes: 1_000_000_000, measure: () => 1 });
  await source.close();
  return { columns: source.columns.map(({ name }) => name), rows };
}
