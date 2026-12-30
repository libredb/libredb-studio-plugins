/** The package's entry: Apache Ignite's manifest and the record that serves its calls. */
import { defineProvider } from "@libredb/provider-sdk/calls";
import manifest from "../libredb-provider.json" with { type: "json" };
import { igniteProviderImpl } from "./provider";

export default defineProvider(manifest, igniteProviderImpl());
