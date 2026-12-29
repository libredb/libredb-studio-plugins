/**
 * The package's entry: the manifest of Microsoft Access, the record that serves its calls, and the functions that write
 * the requests of the tree. The reader the record starts is the package's second program (reader/main.ts).
 */
import { defineProvider } from "@libredb/provider-sdk/calls";
import manifest from "../libredb-provider.json" with { type: "json" };
import { MSACCESS_FUNCTIONS } from "./functions";
import { msaccessProviderImpl } from "./provider";

export default defineProvider(manifest, msaccessProviderImpl(), MSACCESS_FUNCTIONS);
