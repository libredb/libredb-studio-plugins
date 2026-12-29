/** The texts the SDK's reader check mutates and joins: each form of a request, and the pieces its reading turns on. */
export const READER_CORPUS = Object.freeze({
  seed: 311,
  seeds: [
    '{"get": {"collection": "docs", "where": {"lang": "en"}, "limit": 50}}',
    '{"query": {"collection": "docs", "query_embeddings": [[0.1, 0.2]], "n_results": 5}}',
    '{"add": {"collection": "docs", "ids": ["a"], "embeddings": [[1.10, 2]], "metadatas": [{"n": 9007199254740993}]}}',
    '{"upsert": {"database": "team", "collection": "docs", "ids": ["a", "b"], "embeddings": [[1], [2]]}}',
    '{"update": {"collection": "docs", "ids": ["a"], "documents": ["one"]}}',
    '{"delete": {"collection": "docs", "where": {"$and": [{"k": 1}]}}}',
  ],
  tokens: ["{", "}", "[", "]", '"', "\\", ":", ",", "add", "delete", "ids", "where", "\\u0069", "\n", "\u2028", "1e9"],
});
