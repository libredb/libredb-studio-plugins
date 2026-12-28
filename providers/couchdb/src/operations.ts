/**
 * The closed table of what the editor's text may ask for: each operation, the members it takes, and whether it writes.
 * CouchDB answers a request with a member it does not know as though it were not there, or takes one that changes what
 * a write means, so a member outside the table is refused before anything is sent.
 */

const QUERY = [
  ...["selector", "fields", "sort", "limit", "skip", "use_index", "allow_fallback", "conflicts", "update"],
  "partition",
] as const;
const ROWS = [
  ...["partition", "key", "keys", "startkey", "endkey", "inclusive_end", "descending", "include_docs", "conflicts"],
  ...["limit", "skip"],
] as const;

export const OPERATIONS = Object.freeze({
  find: { members: QUERY, writes: false },
  explain: { members: QUERY, writes: false },
  view: {
    members: [
      ...["design", "view", ...ROWS, "startkey_docid", "endkey_docid", "reduce", "group", "group_level", "update"],
    ],
    writes: false,
  },
  all_docs: { members: ROWS, writes: false },
  get: { members: ["id", "rev"], writes: false },
  put: { members: ["doc"], writes: true },
  delete: { members: ["id", "rev"], writes: true },
  bulk_docs: { members: ["docs"], writes: true },
} satisfies Record<string, { readonly members: readonly string[]; readonly writes: boolean }>);

export type OperationName = keyof typeof OPERATIONS;

export const isOperation = (name: string): name is OperationName => Object.hasOwn(OPERATIONS, name);
