/** The texts the SDK's reader check mutates and joins: each form of a request, and the pieces its reading turns on. */
export const READER_CORPUS = Object.freeze({
  seed: 292,
  seeds: [
    '{"find": {"db": "shop", "selector": {"type": "order"}, "limit": 50}}',
    '{"view": {"db": "shop", "design": "main", "view": "by_type", "startkey": ["a", 1.10]}}',
    '{"put": {"db": "shop", "doc": {"_id": "a", "_rev": "1-a", "n": 9007199254740993}}}',
    '{"delete": {"db": "shop", "id": "a", "rev": "1-a"}}',
    '{"bulk_docs": {"db": "team/shop", "docs": [{"_id": "a"}, {"_id": "b", "_rev": "1-b", "_deleted": true}]}}',
  ],
  tokens: [
    "{",
    "}",
    "[",
    "]",
    '"',
    "\\",
    ":",
    ",",
    "put",
    "delete",
    "_rev",
    "_deleted",
    "\\u005f",
    "\n",
    "\u2028",
    "1e9",
  ],
});
