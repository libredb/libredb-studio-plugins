/** The package's entry: Iceberg's manifest, the record that serves its calls, and the functions that write commands. */
import { defineProvider } from "@libredb/provider-sdk/calls";
import manifest from "../libredb-provider.json" with { type: "json" };
import { ICEBERG_FUNCTIONS } from "./functions";
import { icebergProviderImpl } from "./provider";

export default defineProvider(manifest, icebergProviderImpl(), ICEBERG_FUNCTIONS);
