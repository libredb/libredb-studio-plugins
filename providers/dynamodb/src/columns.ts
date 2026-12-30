/**
 * The columns of a result whose items share no schema: the attribute names of the items in the server's first
 * answer, and those a later one brings after them. No column states a type, since an attribute may hold another one in the next item.
 */
import type { Column } from "@libredb/provider-sdk/calls";
import type { JsonObject } from "./client";
import { DynamodbError } from "./errors";

const MAX_COLUMNS = 1_000;
const TOO_MANY =
  "These items have more than 1,000 different attributes. Name the ones to read in ProjectionExpression, or in the SELECT list.";

export interface Columns {
  /** Takes the attributes of `items` and answers the columns they bring, in code point order. */
  add(items: Iterable<JsonObject>): readonly Column[];
  /** Every name so far, each at its column's place. */
  names(): readonly string[];
}

/** The order of two texts by code point, which the default sort's code units are not. */
export function byCodePoint(left: string, right: string): number {
  return Buffer.compare(Buffer.from(left, "utf8"), Buffer.from(right, "utf8"));
}

export function createColumns(): Columns {
  const known = new Set<string>();
  return {
    add(items) {
      const brought = new Set<string>();
      for (const item of items) {
        for (const name of Object.keys(item)) if (!known.has(name)) brought.add(name);
        if (known.size + brought.size > MAX_COLUMNS) throw new DynamodbError("byte-budget-refusal", TOO_MANY);
      }
      const names = [...brought].sort(byCodePoint);
      for (const name of names) known.add(name);
      return names.map((name) => ({ name }));
    },
    names: () => [...known],
  };
}
