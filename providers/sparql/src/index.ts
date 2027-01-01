/**
 * The package's entry: SPARQL's manifest, the record that serves its calls, and the functions that write the
 * requests of the tree.
 */
import { defineProvider } from "@libredb/provider-sdk/calls";
import manifest from "../libredb-provider.json" with { type: "json" };
import { SPARQL_FUNCTIONS } from "./functions";
import { sparqlProviderImpl } from "./provider";

export default defineProvider(manifest, sparqlProviderImpl(), SPARQL_FUNCTIONS);
