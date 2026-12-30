/** The package's entry: Timeplus Proton's manifest and the record that serves its calls. */
import { defineProvider } from "@libredb/provider-sdk/calls";
import manifest from "../libredb-provider.json" with { type: "json" };
import { timeplusProviderImpl } from "./provider";

export default defineProvider(manifest, timeplusProviderImpl());
