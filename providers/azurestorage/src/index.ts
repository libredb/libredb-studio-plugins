/**
 * The package's entry: the manifest of Azure Storage, the record that serves its calls, and the functions that write
 * the reads of the tree and read a pasted connection string.
 */
import { defineProvider } from "@libredb/provider-sdk/calls";
import manifest from "../libredb-provider.json" with { type: "json" };
import { AZURE_FUNCTIONS } from "./functions";
import { azureStorageProviderImpl } from "./provider";

export default defineProvider(manifest, azureStorageProviderImpl(), AZURE_FUNCTIONS);
