/** One text of each operation, and those of a write that name a document that is there. */
import type { OperationName } from "../../src/operations";

export const READS: Readonly<Partial<Record<OperationName, string>>> = Object.freeze({
  find: '{"find": {"db": "shop", "selector": {}}}',
  explain: '{"explain": {"db": "shop", "selector": {}}}',
  view: '{"view": {"db": "shop", "design": "main", "view": "by_type"}}',
  all_docs: '{"all_docs": {"db": "shop"}}',
  get: '{"get": {"db": "shop", "id": "p1"}}',
});

/** Each write in a form that makes documents alone, and in the forms that change or delete one. */
export const MAKES: readonly string[] = Object.freeze([
  '{"put": {"db": "shop", "doc": {"_id": "a"}}}',
  '{"put": {"db": "shop", "doc": {"rev": "1-a", "deleted": true}}}',
  '{"bulk_docs": {"db": "shop", "docs": [{"_id": "a"}, {}]}}',
]);
export const CHANGES: readonly (readonly [OperationName, string])[] = Object.freeze([
  ["put", '{"put": {"db": "shop", "doc": {"_id": "a", "_rev": "1-a"}}}'],
  ["delete", '{"delete": {"db": "shop", "id": "a", "rev": "1-a"}}'],
  ["bulk_docs", '{"bulk_docs": {"db": "shop", "docs": [{"_id": "a"}, {"_id": "b", "_rev": "1-b"}]}}'],
  ["bulk_docs", '{"bulk_docs": {"db": "shop", "docs": [{"_id": "a", "_deleted": true}]}}'],
  ["bulk_docs", '{"bulk_docs": {"db": "shop", "docs": [{"_id": "a", "\\u005frev": "1-a"}]}}'],
]);
