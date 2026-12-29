/** The package's entry: rqlite's manifest, the record that serves its calls and the functions the manifest names. */
import { defineProvider } from "@libredb/provider-sdk/calls";
import manifest from "../libredb-provider.json" with { type: "json" };
import { planStatement, renderPlan } from "./plan";
import { rqliteProviderImpl } from "./provider";

export default defineProvider(manifest, rqliteProviderImpl(), { rqlite: { planStatement, renderPlan } });
