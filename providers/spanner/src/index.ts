/** The package's entry: the manifest of both engines, the record that serves their calls, and the function table. */
import { defineProvider } from "@libredb/provider-sdk/calls";
import manifest from "../libredb-provider.json" with { type: "json" };
import { spannerProviderImpl } from "./provider";
import { SPANNER_FUNCTIONS } from "./requests";

export default defineProvider(manifest, spannerProviderImpl(), SPANNER_FUNCTIONS);
