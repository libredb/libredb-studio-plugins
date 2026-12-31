/**
 * The package's entry: the manifest of Pulsar, the record that serves its calls, and the functions that write the
 * requests of the tree.
 */
import { defineProvider } from "@libredb/provider-sdk/calls";
import manifest from "../libredb-provider.json" with { type: "json" };
import { PULSAR_FUNCTIONS } from "./functions";
import { pulsarProviderImpl } from "./provider";

export default defineProvider(manifest, pulsarProviderImpl(), PULSAR_FUNCTIONS);
