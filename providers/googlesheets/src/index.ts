/** The package's entry: Google Sheets' manifest, the record that serves its calls and the functions the manifest names. */
import { defineProvider } from "@libredb/provider-sdk/calls";
import manifest from "../libredb-provider.json" with { type: "json" };
import { GOOGLE_SHEETS_FUNCTIONS } from "./functions";
import { googleSheetsProviderImpl } from "./provider";

export default defineProvider(manifest, googleSheetsProviderImpl(), GOOGLE_SHEETS_FUNCTIONS);
