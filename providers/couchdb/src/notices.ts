/** What a run says beside its rows. No sentence here names a key, a value or a bookmark. */
import { isObject, memberOf } from "./answer";
import { quoted } from "./refusals";
import type { EditorRequest } from "./request";

export const NESTED = "A value nested deeper than 100 levels is shown as text.";
const NOT_UPDATED = "The index was not brought up to date for this read, so rows may be missing.";
const NO_INDEX = "No matching index found, create an index to optimize query time.";
const MAX_LINES = 10;

/** What the text of a read says about its rows. */
export function noticesOfRequest({ body }: EditorRequest): readonly string[] {
  return Object.hasOwn(body, "update") && body.update !== true ? [NOT_UPDATED] : [];
}

/** Whether `selector` asks for every document or for ids alone, which needs no index but the one of the ids. */
function readsById(selector: unknown): boolean {
  return isObject(selector) && Object.keys(selector).every((name) => name === "_id");
}

/** The server's own warnings of a query, one to a line. */
export function warningsOf(
  answer: unknown,
  { body }: EditorRequest,
  secretForms: readonly string[],
): readonly string[] {
  const warning = memberOf(answer, "warning");
  if (typeof warning !== "string") return [];
  return warning
    .split("\n", MAX_LINES)
    .filter((line) => line !== NO_INDEX || !readsById(body.selector))
    .flatMap((line) => quoted(line.trim(), secretForms) ?? []);
}

/** That a document has `count` fields without a column, for a count that is not 0. */
export function fieldsLeftOut(count: number): readonly string[] {
  if (count === 0) return [];
  const fields = count === 1 ? "1 field whose name is" : `${count} fields whose names are`;
  const shown = count === 1 ? "which is not shown as a column" : "which are not shown as columns";
  return [
    `A document here has ${fields} longer than 1,000 characters, ${shown}. An all_docs with its id as key and include_docs shows it whole.`,
  ];
}

export function openRevisions(count: number): string {
  return `This document has ${count} open revisions. The first is the one other reads answer.`;
}
