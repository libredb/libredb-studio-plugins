/**
 * The package's entry: Meilisearch's manifest, the record that serves its calls, and the functions that write the
 * requests of the tree.
 */
import { defineProvider } from "@libredb/provider-sdk/calls";
import manifest from "../libredb-provider.json" with { type: "json" };
import { MEILISEARCH_FUNCTIONS } from "./functions";
import { meilisearchProviderImpl } from "./provider";

export default defineProvider(manifest, meilisearchProviderImpl(), MEILISEARCH_FUNCTIONS);
