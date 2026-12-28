/**
 * The package's entry: The Things Stack's manifest, the record that serves its calls, and the functions that write the
 * requests of the tree.
 */
import { defineProvider } from "@libredb/provider-sdk/calls";
import manifest from "../libredb-provider.json" with { type: "json" };
import { THETHINGSSTACK_FUNCTIONS } from "./functions";
import { thethingsstackProviderImpl } from "./provider";

export default defineProvider(manifest, thethingsstackProviderImpl(), THETHINGSSTACK_FUNCTIONS);
