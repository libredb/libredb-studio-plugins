/** The package's entry: the manifest of Apache Hive and Apache Impala, the record that serves both, and its functions. */
import { defineProvider } from "@libredb/provider-sdk/calls";
import manifest from "../libredb-provider.json" with { type: "json" };
import { HIVE_FUNCTIONS } from "./functions";
import { hiveProviderImpl } from "./provider";

export default defineProvider(manifest, hiveProviderImpl(), HIVE_FUNCTIONS);
