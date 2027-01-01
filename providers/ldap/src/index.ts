/**
 * The package's entry: the manifest of LDAP, the record that serves its calls, and the functions that write its
 * commands.
 */
import { defineProvider } from "@libredb/provider-sdk/calls";
import manifest from "../libredb-provider.json" with { type: "json" };
import { LDAP_FUNCTIONS } from "./functions";
import { ldapProviderImpl } from "./provider";

export default defineProvider(manifest, ldapProviderImpl(), LDAP_FUNCTIONS);
