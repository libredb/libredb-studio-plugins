/**
 * The facets of a search as one table: a row for each value with its count, in the server's order, and one for each
 * facet of numbers with its figures.
 */
import { type ResultSource, sparseRowsSource } from "@libredb/provider-sdk/calls";
import { figureOf, memberOf } from "./answer";
import type { Send } from "./client";
import { notTypesense } from "./errors";
import { CUT, estimated, fewerValues, noValue } from "./notices";
import type { SearchRequest } from "./request";
import { type Found, searchFor } from "./search";
import { cellOf } from "./values";

const FIGURES = ["min", "max", "sum", "avg"];
const COLUMNS = ["facet", "value", "count", ...FIGURES].map((name) => ({ name }));

type Row = readonly unknown[];

interface Facet {
  readonly name: string;
  readonly values: readonly Row[];
  readonly figures: readonly Row[];
  /** What is said of it beside its rows. */
  readonly notices: readonly string[];
  readonly isWhole: boolean;
}

/** One facet of the answer. */
function facetIn(said: unknown): Facet {
  const [name, counts, stats] = ["field_name", "counts", "stats"].map((member) => memberOf(said, member));
  if (typeof name !== "string" || !Array.isArray(counts)) throw notTypesense();
  const values = counts.map((each: unknown): Row => {
    const count = figureOf(memberOf(each, "count"));
    const value = memberOf(each, "value");
    if (count === undefined || value === undefined) throw notTypesense();
    return [name, cellOf(value).value, count, ...FIGURES.map(() => undefined)];
  });
  const all = figureOf(memberOf(stats, "total_values")) ?? values.length;
  const isWhole = all <= values.length;
  const hasFigures = memberOf(stats, "min") !== undefined;
  return {
    name,
    values,
    figures: hasFigures
      ? [[name, undefined, undefined, ...FIGURES.map((figure) => cellOf(memberOf(stats, figure)).value)]]
      : [],
    notices: [
      ...(values.length === 0 && isWhole ? [noValue(name)] : []),
      ...(isWhole ? [] : [fewerValues(name, values.length, all)]),
      ...(memberOf(said, "sampled") === true ? [estimated(name)] : []),
    ],
    isWhole,
  };
}

export async function readFacets(
  send: Send,
  request: SearchRequest,
): Promise<{ readonly result: ResultSource; readonly notices: readonly string[] }> {
  const { body, cut } = (await searchFor(send, request, [{ offset: 0, limit: 0 }])).found[0] as Found;
  const said = memberOf(body, "facet_counts");
  if (!Array.isArray(said)) throw notTypesense();
  const facets = said.map(facetIn);
  const rows = [...facets.flatMap(({ values }) => values), ...facets.flatMap(({ figures }) => figures)];
  const isWhole = !cut && facets.every((facet) => facet.isWhole);
  return {
    result: sparseRowsSource(COLUMNS, rows, isWhole ? rows.length : undefined),
    notices: [...(cut ? [CUT] : []), ...facets.flatMap(({ notices }) => notices)],
  };
}
