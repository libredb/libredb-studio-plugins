/**
 * The closed table of what the editor's text may ask for: each operation, the members it takes, and whether it writes.
 * Chroma answers a request with a member it does not know as though it were not there, so a member outside the table is
 * refused before anything is sent.
 */

const FILTERS = ["ids", "where", "where_document"] as const;
const RECORDS = ["ids", "embeddings", "documents", "metadatas", "uris"] as const;

export const OPERATIONS = Object.freeze({
  get: { members: [...FILTERS, "include", "limit", "offset"], writes: false },
  query: { members: ["query_embeddings", "n_results", ...FILTERS, "include"], writes: false },
  count: { members: [], writes: false },
  add: { members: RECORDS, writes: true },
  update: { members: RECORDS, writes: true },
  upsert: { members: RECORDS, writes: true },
  delete: { members: FILTERS, writes: true },
} satisfies Record<string, { readonly members: readonly string[]; readonly writes: boolean }>);

export type OperationName = keyof typeof OPERATIONS;

export const isOperation = (name: string): name is OperationName => Object.hasOwn(OPERATIONS, name);
