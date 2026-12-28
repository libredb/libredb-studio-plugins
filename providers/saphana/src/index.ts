/** The package's entry: the manifest of SAP HANA and the record that serves it. */
import { defineProvider } from "@libredb/provider-sdk/calls";
import manifest from "../libredb-provider.json" with { type: "json" };
import { hanaProviderImpl } from "./provider";

export default defineProvider(manifest, hanaProviderImpl());
