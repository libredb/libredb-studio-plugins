/** The package's entry: Harper's manifest and the record that serves its calls. */
import { defineProvider } from "@libredb/provider-sdk/calls";
import manifest from "../libredb-provider.json" with { type: "json" };
import { HARPER_FUNCTIONS } from "./cell-edit";
import { harperProviderImpl } from "./provider";

export default defineProvider(manifest, harperProviderImpl(), HARPER_FUNCTIONS);
