/** The package's entry: Exasol's manifest and the record that serves its calls. */
import { defineProvider } from "@libredb/provider-sdk/calls";
import manifest from "../libredb-provider.json" with { type: "json" };
import { exasolProviderImpl } from "./provider";

export default defineProvider(manifest, exasolProviderImpl());
