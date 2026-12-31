/** The package's entry: the manifest of InterSystems IRIS, the record that serves its calls and the function it names. */
import { defineProvider } from "@libredb/provider-sdk/calls";
import manifest from "../libredb-provider.json" with { type: "json" };
import { irisProviderImpl } from "./provider";
import { IRIS_FUNCTIONS } from "./sql-writing";

export default defineProvider(manifest, irisProviderImpl(), IRIS_FUNCTIONS);
