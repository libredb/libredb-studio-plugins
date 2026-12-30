/**
 * The package's entry: Salesforce's manifest, the record that serves its calls, and the functions that write the
 * queries of the tree.
 */
import { defineProvider } from "@libredb/provider-sdk/calls";
import manifest from "../libredb-provider.json" with { type: "json" };
import { SALESFORCE_FUNCTIONS } from "./functions";
import { salesforceProviderImpl } from "./provider";

export default defineProvider(manifest, salesforceProviderImpl(), SALESFORCE_FUNCTIONS);
