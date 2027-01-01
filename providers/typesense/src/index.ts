/**
 * The package's entry: Typesense's manifest, the record that serves its calls, and the functions that write the
 * requests of the tree.
 */
import { defineProvider } from "@libredb/provider-sdk/calls";
import manifest from "../libredb-provider.json" with { type: "json" };
import { TYPESENSE_FUNCTIONS } from "./functions";
import { typesenseProviderImpl } from "./provider";

export default defineProvider(manifest, typesenseProviderImpl(), TYPESENSE_FUNCTIONS);
