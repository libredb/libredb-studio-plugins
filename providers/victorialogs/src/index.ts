/**
 * The package's entry: VictoriaLogs's manifest, the record that serves its calls, and the functions that write the
 * requests of the tree.
 */
import { defineProvider } from "@libredb/provider-sdk/calls";
import manifest from "../libredb-provider.json" with { type: "json" };
import { VICTORIALOGS_FUNCTIONS } from "./functions";
import { victorialogsProviderImpl } from "./provider";

export default defineProvider(manifest, victorialogsProviderImpl(), VICTORIALOGS_FUNCTIONS);
