/**
 * The package's entry: Dgraph's manifest, the record that serves its calls, and the functions that write the queries
 * of the tree.
 */
import { defineProvider } from "@libredb/provider-sdk/calls";
import manifest from "../libredb-provider.json" with { type: "json" };
import { DGRAPH_FUNCTIONS } from "./functions";
import { dgraphProviderImpl } from "./provider";

export default defineProvider(manifest, dgraphProviderImpl(), DGRAPH_FUNCTIONS);
