/**
 * The closed tables of what a request of the editor may hold: its four operations, the members of each, and the names
 * under `params`.
 *
 * The parameters are listed by name, for highlighting as well, because the transformer `[subquery]` takes the parameters
 * under its field's name for a request of its own.
 */
interface EditorOperation {
  readonly writes: boolean;
  readonly members: readonly string[];
}

export const EDITOR_OPERATIONS = Object.freeze({
  query: {
    writes: false,
    members: ["collection", "query", "filter", "fields", "sort", "limit", "offset", "facet", "params"],
  },
  add: { writes: true, members: ["collection", "docs", "commit", "commitWithin"] },
  delete: { writes: true, members: ["collection", "ids", "query", "commit", "commitWithin"] },
  commit: { writes: true, members: ["collection"] },
} satisfies Record<string, EditorOperation>);

export type EditorOperationName = keyof typeof EDITOR_OPERATIONS;

export function isEditorOperation(name: string): name is EditorOperationName {
  return Object.hasOwn(EDITOR_OPERATIONS, name);
}

/** The parameters of the query parsers, of dates and of how a SolrCloud spreads a search. */
const SEARCH_PARAMETERS: ReadonlySet<string> = new Set([
  "defType",
  "df",
  "q.op",
  "q.alt",
  "qf",
  "pf",
  "pf2",
  "pf3",
  "ps",
  "ps2",
  "ps3",
  "qs",
  "mm",
  "mm.autoRelax",
  "tie",
  "bq",
  "bf",
  "boost",
  "uf",
  "lowercaseOperators",
  "stopwords",
  "sow",
  "NOW",
  "TZ",
  "_route_",
  "shards.tolerant",
  "shards.preference",
]);

/** Every name `org.apache.solr.common.params.HighlightParams` of Solr 9.11.0 and 10.1.0 states. */
const HIGHLIGHT_PARAMETERS: ReadonlySet<string> = new Set([
  "hl",
  "hl.alternateField",
  "hl.boundaryScanner",
  "hl.bs.chars",
  "hl.bs.country",
  "hl.bs.language",
  "hl.bs.maxScan",
  "hl.bs.separator",
  "hl.bs.type",
  "hl.bs.variant",
  "hl.cacheFieldValCharsThreshold",
  "hl.defaultSummary",
  "hl.encoder",
  "hl.fl",
  "hl.formatter",
  "hl.fragAlignRatio",
  "hl.fragListBuilder",
  "hl.fragmenter",
  "hl.fragmentsBuilder",
  "hl.fragsize",
  "hl.fragsizeIsMinimum",
  "hl.highlightAlternate",
  "hl.highlightMultiTerm",
  "hl.increment",
  "hl.maxAlternateFieldLength",
  "hl.maxAnalyzedChars",
  "hl.maxMultiValuedToExamine",
  "hl.maxMultiValuedToMatch",
  "hl.mergeContiguous",
  "hl.method",
  "hl.multiValuedSeparatorChar",
  "hl.offsetSource",
  "hl.passageSort",
  "hl.payloads",
  "hl.phraseLimit",
  "hl.preserveMulti",
  "hl.q",
  "hl.qparser",
  "hl.queryFieldPattern",
  "hl.regex.maxAnalyzedChars",
  "hl.regex.pattern",
  "hl.regex.slop",
  "hl.requireFieldMatch",
  "hl.score.b",
  "hl.score.k1",
  "hl.score.pivot",
  "hl.simple.post",
  "hl.simple.pre",
  "hl.snippets",
  "hl.tag.ellipsis",
  "hl.tag.post",
  "hl.tag.pre",
  "hl.usePhraseHighlighter",
  "hl.weightMatches",
]);

/** Whether `params` may hold `name`; a parameter of highlighting may be set for one field, as `f.<field>.hl.fl`. */
export function isParameter(name: string): boolean {
  return SEARCH_PARAMETERS.has(name) || HIGHLIGHT_PARAMETERS.has(name.replace(/^f\.[A-Za-z0-9_]+\./, ""));
}
