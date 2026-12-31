/**
 * The package's entry: Consul's manifest, the record that serves its calls, and the functions that write the
 * commands of the tree and the Keys panel.
 */
import { defineProvider } from "@libredb/provider-sdk/calls";
import manifest from "../libredb-provider.json" with { type: "json" };
import { CONSUL_FUNCTIONS } from "./functions";
import { consulProviderImpl } from "./provider";

export default defineProvider(manifest, consulProviderImpl(), CONSUL_FUNCTIONS);
