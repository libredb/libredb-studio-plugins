/** The package's entry: the provider record over its manifest, its calls and its function table. It loads no driver. */
import { defineProvider } from "@libredb/provider-sdk/calls";
import manifest from "../libredb-provider.json" with { type: "json" };
import { GNMI_FUNCTIONS } from "./functions";
import { gnmiProviderImpl } from "./provider";

export default defineProvider(manifest, gnmiProviderImpl(), GNMI_FUNCTIONS);
