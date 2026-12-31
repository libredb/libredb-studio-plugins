/** The package's entry: the manifest of both engines and the record that serves their calls. */
import { defineProvider } from "@libredb/provider-sdk/calls";
import manifest from "../libredb-provider.json" with { type: "json" };
import { iotdbProviderImpl } from "./provider";

export default defineProvider(manifest, iotdbProviderImpl());
