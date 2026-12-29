/**
 * The closed tables of what a request of the editor may hold: its six operations and the members of each. The members
 * are those of Meilisearch's own request bodies, but `index`, which its addresses hold.
 */
interface EditorOperation {
  readonly writes: boolean;
  readonly members: readonly string[];
}

export const EDITOR_OPERATIONS = Object.freeze({
  documents: { writes: false, members: ["index", "ids", "filter", "sort", "fields", "limit", "offset"] },
  search: {
    writes: false,
    members: [
      "index",
      "q",
      "filter",
      "sort",
      "facets",
      "limit",
      "offset",
      "attributesToRetrieve",
      "attributesToSearchOn",
      "attributesToHighlight",
      "highlightPreTag",
      "highlightPostTag",
      "attributesToCrop",
      "cropLength",
      "cropMarker",
      "matchingStrategy",
      "distinct",
      "locales",
      "rankingScoreThreshold",
      "showRankingScore",
      "showRankingScoreDetails",
      "showMatchesPosition",
      "vector",
      "hybrid",
    ],
  },
  tasks: { writes: false, members: ["uids", "statuses", "types", "indexUids", "limit"] },
  add: { writes: true, members: ["index", "documents"] },
  update: { writes: true, members: ["index", "documents"] },
  delete: { writes: true, members: ["index", "ids", "filter"] },
} satisfies Record<string, EditorOperation>);

export type OperationName = keyof typeof EDITOR_OPERATIONS;

export function isOperation(name: string): name is OperationName {
  return Object.hasOwn(EDITOR_OPERATIONS, name);
}

/** What shapes the hits of a search, which a search for facets answers none of. */
export const HIT_MEMBERS: readonly string[] = [
  "limit",
  "offset",
  "attributesToRetrieve",
  "attributesToHighlight",
  "highlightPreTag",
  "highlightPostTag",
  "attributesToCrop",
  "cropLength",
  "cropMarker",
  "showRankingScore",
  "showRankingScoreDetails",
  "showMatchesPosition",
];
