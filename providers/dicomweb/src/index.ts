/**
 * The package's entry: the manifest of a DICOMweb archive, the record that serves its calls, and the functions that
 * write the requests of the tree.
 */
import { defineProvider } from "@libredb/provider-sdk/calls";
import manifest from "../libredb-provider.json" with { type: "json" };
import { DICOMWEB_FUNCTIONS } from "./functions";
import { dicomwebProviderImpl } from "./provider";

export default defineProvider(manifest, dicomwebProviderImpl(), DICOMWEB_FUNCTIONS);
