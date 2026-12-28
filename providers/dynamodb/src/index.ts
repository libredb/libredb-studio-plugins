/**
 * The package's entry: DynamoDB's manifest, the record that serves its calls, and the functions that write the
 * requests of the tree.
 */
import { defineProvider } from "@libredb/provider-sdk/calls";
import manifest from "../libredb-provider.json" with { type: "json" };
import { DYNAMODB_FUNCTIONS } from "./functions";
import { dynamodbProviderImpl } from "./provider";

export default defineProvider(manifest, dynamodbProviderImpl(), DYNAMODB_FUNCTIONS);
