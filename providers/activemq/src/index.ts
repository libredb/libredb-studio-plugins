/**
 * The package's entry: the manifest of the two engines, the record that serves their calls, and the functions that write
 * the commands of the tree.
 */
import { defineProvider } from "@libredb/provider-sdk/calls";
import manifest from "../libredb-provider.json" with { type: "json" };
import { ACTIVEMQ_FUNCTIONS } from "./functions";
import { activemqProviderImpl } from "./provider";

export default defineProvider(manifest, activemqProviderImpl(), ACTIVEMQ_FUNCTIONS);
