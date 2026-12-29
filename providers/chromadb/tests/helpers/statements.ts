/** One text of each operation. */
import type { OperationName } from "../../src/operations";

export const READS: Readonly<Partial<Record<OperationName, string>>> = Object.freeze({
  get: '{"get": {"collection": "docs"}}',
  query: '{"query": {"collection": "docs", "query_embeddings": [[1, 2]]}}',
  count: '{"count": {"collection": "docs"}}',
});

/** The write that makes records alone, and those that change or delete one that is there. */
export const MAKES: readonly string[] = Object.freeze([
  '{"add": {"collection": "docs", "ids": ["a"], "embeddings": [[1, 2]]}}',
]);
export const CHANGES: readonly (readonly [OperationName, string])[] = Object.freeze([
  ["update", '{"update": {"collection": "docs", "ids": ["a"], "documents": ["one"]}}'],
  ["upsert", '{"upsert": {"collection": "docs", "ids": ["a"], "embeddings": [[1, 2]]}}'],
  ["delete", '{"delete": {"collection": "docs", "ids": ["a"]}}'],
  ["delete", '{"delete": {"collection": "docs", "where": {"k": 1}}}'],
  ["delete", '{"\\u0064elete": {"collection": "docs", "where_document": {"$contains": "x"}}}'],
]);
