/** The package's entry: the provider record over ChirpStack's manifest, its implementation and its function table. */
import { defineProvider } from "@libredb/provider-sdk/calls";
import manifest from "../libredb-provider.json" with { type: "json" };
import { CHIRPSTACK_FUNCTIONS } from "./functions";
import { chirpstackProviderImpl } from "./provider";

export default defineProvider(manifest, chirpstackProviderImpl(), CHIRPSTACK_FUNCTIONS);
