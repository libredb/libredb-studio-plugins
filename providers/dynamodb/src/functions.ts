/**
 * The requests Studio writes for a table of the tree, and the package's function table. A click reads the table's
 * first items; Generate Query names the partition key, which a description lists first, because a query without it is
 * none. The key stands behind placeholders, since its name may be a reserved word or hold a dot.
 */
import type { DialectRequestColumn } from "@libredb/provider-sdk/calls";
import { dynamodbConfirmation } from "./confirmation";
import { shownSentence } from "./shown";

/** A value of each type a key can have, for the user to write over. */
const EXAMPLE_VALUES: Readonly<Record<string, string>> = Object.freeze({ S: "value", N: "0", B: "AA==" });

/** `name` in JSON's quotes, with each character that would be drawn as nothing or move the text written as its escape. */
const quoted = (name: string): string => shownSentence(JSON.stringify(name));

export function dynamodbTable(path: readonly string[]): string {
  return `{"Scan": {"TableName": ${quoted(path[0] as string)}, "Limit": 50}}`;
}

export function dynamodbSelect(path: readonly string[], columns: readonly DialectRequestColumn[] = []): string {
  const [key] = columns;
  if (key === undefined || !Object.hasOwn(EXAMPLE_VALUES, key.type)) return dynamodbTable(path);
  return `{
  "Query": {
    "TableName": ${quoted(path[0] as string)},
    "KeyConditionExpression": "#pk = :pk",
    "ExpressionAttributeNames": { "#pk": ${quoted(key.name)} },
    "ExpressionAttributeValues": { ":pk": { "${key.type}": "${EXAMPLE_VALUES[key.type]}" } }
  }
}`;
}

/** The package's function table, by engine id and by the name the manifest states. */
export const DYNAMODB_FUNCTIONS = Object.freeze({
  dynamodb: Object.freeze({ dynamodbTable, dynamodbSelect, dynamodbConfirmation }),
});
