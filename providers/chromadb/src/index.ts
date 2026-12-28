/**
 * The package's entry: Chroma's manifest, the record that serves its calls, and the functions that write the
 * requests of the tree.
 */
import { defineProvider } from "@libredb/provider-sdk/calls";
import manifest from "../libredb-provider.json" with { type: "json" };
import { CHROMADB_FUNCTIONS } from "./functions";
import { chromadbProviderImpl } from "./provider";

export default defineProvider(manifest, chromadbProviderImpl(), CHROMADB_FUNCTIONS);
