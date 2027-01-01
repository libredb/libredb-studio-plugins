/**
 * The closed table of what a request of the editor may hold: its one operation and the members of it. They are the
 * server's own names of the parameters of a search. The server takes a parameter it does not know without a word, so a
 * member that is not here is refused before anything is sent.
 */
export const TYPESENSE_OPERATIONS = Object.freeze({
  search: {
    members: [
      "collection",
      "q",
      "query_by",
      "query_by_weights",
      "filter_by",
      "sort_by",
      "vector_query",
      "include_fields",
      "exclude_fields",
      "limit",
      "offset",
      "prefix",
      "infix",
      "num_typos",
      "text_match_type",
      "drop_tokens_threshold",
      "typo_tokens_threshold",
      "prioritize_exact_match",
      "exhaustive_search",
      "highlight_fields",
      "highlight_full_fields",
      "highlight_affix_num_tokens",
      "pinned_hits",
      "hidden_hits",
      "enable_curations",
      "enable_synonyms",
      "synonym_sets",
      "stopwords",
      "search_cutoff_ms",
      "facet_by",
      "facet_query",
      "max_facet_values",
    ],
  },
} satisfies Record<string, { readonly members: readonly string[] }>);

/** What shapes the hits of a search, which a search for facets answers none of. */
export const HIT_MEMBERS: readonly string[] = [
  "limit",
  "offset",
  "include_fields",
  "exclude_fields",
  "highlight_fields",
  "highlight_full_fields",
  "highlight_affix_num_tokens",
  "pinned_hits",
  "hidden_hits",
];

/** What belongs to a search for facets alone. */
export const FACET_MEMBERS: readonly string[] = ["facet_query", "max_facet_values"];

/** Parameters of the server that are not sent, each with what to do in its place. */
const NOT_SENT: Readonly<Record<string, string>> = Object.assign(Object.create(null) as Record<string, string>, {
  page: "Use limit and offset.",
  per_page: "Use limit and offset.",
  limit_hits: "Use limit.",
  preset:
    "A preset may switch on more than a search, so it is not sent. Write its parameters here: the tree shows them.",
  enable_overrides: "Use enable_curations. It is sent to every version under its own name.",
  group_by: "Groups are not shown here. Count them with facet_by.",
  group_limit: "Groups are not shown here. Count them with facet_by.",
});
const CALLS_A_MODEL = /^(?:conversation|voice_query|personalization_|nl_)/;
const MODEL = "This would call a model of the server. The editor searches alone.";

/** What is said of a parameter of the server that is not sent, or undefined for any other name. */
export function notSent(name: string): string | undefined {
  return CALLS_A_MODEL.test(name) ? MODEL : NOT_SENT[name];
}
