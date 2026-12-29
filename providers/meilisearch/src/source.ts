/**
 * The source of an index: the server's own JSON of it, of its settings and of its statistics. No text of it creates
 * the index again. Of each answer only the members on a list are shown, and the names of the others beside them.
 */
import {
  applySourceBound,
  indentedJson,
  type ObjectSourceDocument,
  type ObjectSourcePart,
  SOURCE_CHARACTER_LIMIT,
} from "@libredb/provider-sdk/calls";
import { isObject, type JsonObject } from "./answer";
import type { Send } from "./client";
import { isPermissionRefusal, notMeilisearch } from "./errors";
import { nameOf } from "./objects";

const INDEX = ["uid", "primaryKey", "createdAt", "updatedAt"];
const SETTINGS = [
  "displayedAttributes",
  "searchableAttributes",
  "filterableAttributes",
  "sortableAttributes",
  "rankingRules",
  "stopWords",
  "nonSeparatorTokens",
  "separatorTokens",
  "dictionary",
  "synonyms",
  "distinctAttribute",
  "proximityPrecision",
  "typoTolerance",
  "wordPosition",
  "faceting",
  "pagination",
  "searchCutoffMs",
  "localizedAttributes",
  "facetSearch",
  "prefixSearch",
  "embedders",
];
const EMBEDDER = [
  "source",
  "model",
  "revision",
  "pooling",
  "dimensions",
  "binaryQuantized",
  "distribution",
  "documentTemplateMaxBytes",
];
const STATISTICS = [
  "numberOfDocuments",
  "rawDocumentDbSize",
  "avgDocumentSize",
  "indexSize",
  "usedIndexSize",
  "isIndexing",
  "numberOfEmbeddings",
  "numberOfEmbeddedDocuments",
  "fieldDistribution",
];

/** The members of `value` on the list `shown`, and the names of the others where it has any. */
function listed(value: JsonObject, shown: readonly string[]): JsonObject {
  const others = Object.keys(value).filter((name) => !shown.includes(name));
  const members = Object.entries(value).filter(([name]) => shown.includes(name));
  return Object.fromEntries(others.length === 0 ? members : [...members, ["not shown", others]]);
}

function settingsShown(settings: JsonObject): JsonObject {
  const shown = listed(settings, SETTINGS);
  const { embedders } = settings;
  if (embedders === undefined) return shown;
  // Anything but embedders by their names is no form this package can look through.
  if (!isObject(embedders)) return { ...shown, embedders: null };
  const each = Object.entries(embedders).map(([name, embedder]): [string, unknown] => [
    name,
    isObject(embedder) ? listed(embedder, EMBEDDER) : null,
  ]);
  return { ...shown, embedders: Object.fromEntries(each) };
}

interface PartRead {
  readonly id: string;
  readonly label: string;
  readonly route: "index" | "settings" | "indexStats";
  shown(value: JsonObject): JsonObject;
}

const OF_INDEX: PartRead = { id: "index", label: "Index", route: "index", shown: (value) => listed(value, INDEX) };
const OF_SETTINGS: PartRead = { id: "settings", label: "Settings", route: "settings", shown: settingsShown };
const OF_STATISTICS: PartRead = {
  id: "statistics",
  label: "Statistics",
  route: "indexStats",
  shown: (value) => listed(value, STATISTICS),
};

export async function readSource(send: Send, path: readonly string[], kind: string): Promise<ObjectSourceDocument> {
  const index = nameOf(path);
  const partOf = async ({ id, label, route, shown }: PartRead): Promise<ObjectSourcePart> => {
    try {
      const { body } = await send({ route, index });
      if (!isObject(body)) throw notMeilisearch();
      const { text, truncated } = applySourceBound(indentedJson(shown(body)), SOURCE_CHARACTER_LIMIT);
      const part = { id, label, text, language: "json", form: "partial", origin: "rendered" } as const;
      return truncated === undefined ? part : { ...part, truncated };
    } catch (error) {
      if (!isPermissionRefusal(error)) throw error;
      return { id, label, unavailable: error.message };
    }
  };
  return {
    path,
    kind,
    parts: await Promise.all([partOf(OF_INDEX), partOf(OF_SETTINGS), partOf(OF_STATISTICS)]),
  };
}
