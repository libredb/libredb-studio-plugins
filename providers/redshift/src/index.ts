/** The package's entry: the manifest of Amazon Redshift, the record that serves it, and its functions. */
import { defineProvider } from "@libredb/provider-sdk/calls";
import manifest from "../libredb-provider.json" with { type: "json" };
import { REDSHIFT_FUNCTIONS } from "./functions";
import { redshiftProviderImpl } from "./provider";

export default defineProvider(manifest, redshiftProviderImpl(), REDSHIFT_FUNCTIONS);
