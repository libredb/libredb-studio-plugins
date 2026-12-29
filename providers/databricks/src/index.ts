/** The package's entry: Databricks' manifest, the record that serves its calls and the functions the manifest names. */
import { defineProvider } from "@libredb/provider-sdk/calls";
import manifest from "../libredb-provider.json" with { type: "json" };
import { DATABRICKS_FUNCTIONS } from "./functions";
import { databricksProviderImpl } from "./provider";

export default defineProvider(manifest, databricksProviderImpl(), DATABRICKS_FUNCTIONS);
