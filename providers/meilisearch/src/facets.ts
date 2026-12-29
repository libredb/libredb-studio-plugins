/**
 * The facets of a search as one table: a row for each value with its count, and one for each facet that has figures.
 * The answer names the values as members of an object, which JavaScript hands out with those that look like whole
 * numbers first, so where the index orders them by count they are put in that order again.
 */
import { type ResultSource, sparseRowsSource } from "@libredb/provider-sdk/calls";
import { figureOf, isObject, type JsonObject, memberOf } from "./answer";
import type { Send } from "./client";
import { notMeilisearch, permitted } from "./errors";
import type { ReadRequest } from "./request";
import { shownSentence } from "./shown";
import { cellOf } from "./values";

/** How many values an index answers for one facet unless its settings say otherwise. */
const USUAL_MOST = 100;
const COLUMNS = ["facet", "value", "count", "min", "max"].map((name) => ({ name }));
const MAX_NAMES_SHOWN = 10;

type Row = readonly unknown[];

/** The facets `names` as a sentence lists them. */
function listed(names: readonly string[]): string {
  const shown = names.slice(0, MAX_NAMES_SHOWN).map((name) => shownSentence(name.slice(0, 64)));
  const others = names.length - shown.length;
  return `${shown.join(", ")}${others === 0 ? "" : ` and ${others.toLocaleString("en-US")} more`}`;
}

/** The values of one facet with their counts, in the index's order. */
function valuesOf(facet: string, values: unknown, byCount: boolean): readonly Row[] {
  if (!isObject(values)) throw notMeilisearch();
  const entries = Object.entries(values).map(([value, count]) => [value, figureOf(count) ?? 0] as const);
  if (byCount) entries.sort(([, left], [, right]) => right - left);
  return entries.map(([value, count]) => [facet, value, count]);
}

export async function readFacets(
  send: Send,
  { index, body }: ReadRequest,
): Promise<{ readonly result: ResultSource; readonly notices: readonly string[] }> {
  const [{ body: answer }, settings] = await Promise.all([
    send({ route: "search", index, body: JSON.stringify({ ...body, limit: 0 }) }),
    permitted(send({ route: "faceting", index })),
  ]);
  const distribution = memberOf(answer, "facetDistribution");
  const stats = memberOf(answer, "facetStats");
  if (!isObject(distribution)) throw notMeilisearch();
  const most = figureOf(memberOf(settings?.body, "maxValuesPerFacet")) ?? USUAL_MOST;
  const orders = memberOf(settings?.body, "sortFacetValuesBy");
  const orderOf = (facet: string): unknown => memberOf(orders, facet) ?? memberOf(orders, "*");

  const rows: Row[] = [];
  const empty: string[] = [];
  const full: string[] = [];
  for (const [facet, found] of Object.entries(distribution)) {
    const values = valuesOf(facet, found, orderOf(facet) === "count");
    if (values.length === 0) empty.push(facet);
    if (values.length >= most) full.push(facet);
    for (const row of values) rows.push(row);
  }
  for (const [facet, figures] of Object.entries(isObject(stats) ? stats : ({} as JsonObject))) {
    const [min, max] = [memberOf(figures, "min"), memberOf(figures, "max")].map((figure) => cellOf(figure).value);
    rows.push([facet, undefined, undefined, min, max]);
  }
  const cells = rows.map((row) => COLUMNS.map((_column, at) => row[at]));
  return {
    result: sparseRowsSource(COLUMNS, cells, full.length === 0 ? rows.length : undefined),
    notices: [
      ...(empty.length === 0 ? [] : [`No value among the matches: ${listed(empty)}.`]),
      ...(full.length === 0
        ? []
        : [
            `This index answers at most ${most.toLocaleString("en-US")} values of one facet, and there may be more: ${listed(full)}.`,
          ]),
    ],
  };
}
