/**
 * The package's entry: HBase's manifest, the record that serves its calls, and the functions that write the commands of
 * the tree and read which of them ask first.
 */
import { defineProvider } from "@libredb/provider-sdk/calls";
import manifest from "../libredb-provider.json" with { type: "json" };
import { HBASE_FUNCTIONS } from "./functions";
import { hbaseProviderImpl } from "./provider";

export default defineProvider(manifest, hbaseProviderImpl(), HBASE_FUNCTIONS);
