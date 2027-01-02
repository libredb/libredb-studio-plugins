/**
 * The package's entry: the manifest of a FHIR server, the record that serves its calls, and the functions that write the
 * requests of the tree.
 */
import { defineProvider } from "@libredb/provider-sdk/calls";
import manifest from "../libredb-provider.json" with { type: "json" };
import { FHIR_FUNCTIONS } from "./functions";
import { fhirProviderImpl } from "./provider";

export default defineProvider(manifest, fhirProviderImpl(), FHIR_FUNCTIONS);
