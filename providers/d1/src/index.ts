/**
 * The package's entry: the provider record over Cloudflare D1's manifest and its implementation, which sends SQL to
 * Cloudflare's D1 REST API through the SDK's request and the egress service each call hands it.
 */
import { defineProvider } from "@libredb/provider-sdk/calls";
import manifest from "../libredb-provider.json" with { type: "json" };
import { d1ProviderImpl } from "./provider";

export default defineProvider(manifest, d1ProviderImpl());
