/**
 * The package's entry: SurrealDB's manifest, the record that serves its calls, and the functions that write the
 * requests of the tree and read what a text does.
 */
import { defineProvider } from "@libredb/provider-sdk/calls";
import manifest from "../libredb-provider.json" with { type: "json" };
import { SURREALDB_FUNCTIONS } from "./generators";
import { surrealdbProviderImpl } from "./provider";

export default defineProvider(manifest, surrealdbProviderImpl(), SURREALDB_FUNCTIONS);
