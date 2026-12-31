/**
 * The package's entry: the manifest of ZooKeeper, the record that serves its calls, and the functions that write its
 * commands and read what asks first.
 */
import { defineProvider } from "@libredb/provider-sdk/calls";
import manifest from "../libredb-provider.json" with { type: "json" };
import { ZOOKEEPER_FUNCTIONS } from "./functions";
import { zookeeperProviderImpl } from "./provider";

export default defineProvider(manifest, zookeeperProviderImpl(), ZOOKEEPER_FUNCTIONS);
