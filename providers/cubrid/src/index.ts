/** The package's entry: the manifest of CUBRID and the record that serves it. */
import { defineProvider } from "@libredb/provider-sdk/calls";
import manifest from "../libredb-provider.json" with { type: "json" };
import { cubridProviderImpl } from "./provider";

export default defineProvider(manifest, cubridProviderImpl());
