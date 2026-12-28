/**
 * The package's entry: Solr's manifest, the record that serves its calls, and the functions that write the requests of
 * the tree.
 */
import { defineProvider } from "@libredb/provider-sdk/calls";
import manifest from "../libredb-provider.json" with { type: "json" };
import { SOLR_FUNCTIONS } from "./functions";
import { solrProviderImpl } from "./provider";

export default defineProvider(manifest, solrProviderImpl(), SOLR_FUNCTIONS);
