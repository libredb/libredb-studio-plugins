/**
 * The package's entry: Graylog's manifest, the record that serves its calls, and the functions that write the queries of
 * the tree.
 */
import { defineProvider } from "@libredb/provider-sdk/calls";
import manifest from "../libredb-provider.json" with { type: "json" };
import { GRAYLOG_FUNCTIONS } from "./functions";
import { graylogProviderImpl } from "./provider";

export default defineProvider(manifest, graylogProviderImpl(), GRAYLOG_FUNCTIONS);
