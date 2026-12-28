/**
 * The closed table of the operations a request can name: the only names the client sends. The first six are the ones a
 * JSON request of the editor may hold, each with the members of the API a user may write; `ExecuteStatement` is what a
 * PartiQL text is sent as, and the rest are sent by the package alone.
 *
 * A server ignores a member it does not know, so the members are a closed list too: `Limits` in the place of `Limit`
 * would read the whole table. The members the expressions replaced are left out, each with the name of its successor.
 */
interface EditorOperation {
  readonly writes: boolean;
  readonly members: readonly string[];
}

const NAMES_AND_VALUES = ["ExpressionAttributeNames", "ExpressionAttributeValues"] as const;
const PAGED = ["ExclusiveStartKey", "Limit", "Select", "ConsistentRead"] as const;
const WRITTEN = ["ConditionExpression", ...NAMES_AND_VALUES, "ReturnValues"] as const;

export const EDITOR_OPERATIONS = Object.freeze({
  GetItem: {
    writes: false,
    members: ["TableName", "Key", "ConsistentRead", "ProjectionExpression", "ExpressionAttributeNames"],
  },
  Query: {
    writes: false,
    members: [
      "TableName",
      "IndexName",
      "KeyConditionExpression",
      "FilterExpression",
      "ProjectionExpression",
      ...NAMES_AND_VALUES,
      ...PAGED,
      "ScanIndexForward",
    ],
  },
  Scan: {
    writes: false,
    members: [
      "TableName",
      "IndexName",
      "FilterExpression",
      "ProjectionExpression",
      ...NAMES_AND_VALUES,
      ...PAGED,
      "Segment",
      "TotalSegments",
    ],
  },
  PutItem: { writes: true, members: ["TableName", "Item", ...WRITTEN] },
  UpdateItem: { writes: true, members: ["TableName", "Key", "UpdateExpression", ...WRITTEN] },
  DeleteItem: { writes: true, members: ["TableName", "Key", ...WRITTEN] },
} satisfies Record<string, EditorOperation>);

export type EditorOperationName = keyof typeof EDITOR_OPERATIONS;

/** Every operation the client sends. */
export type OperationName =
  EditorOperationName | "ExecuteStatement" | "ListTables" | "DescribeTable" | "DescribeTimeToLive" | "DescribeLimits";

/** The members of the API's first form, each with the expression that replaced it. */
export const REPLACED_MEMBERS: Readonly<Record<string, string>> = Object.freeze({
  AttributesToGet: "ProjectionExpression",
  AttributeUpdates: "UpdateExpression",
  ConditionalOperator: "ConditionExpression or FilterExpression",
  Expected: "ConditionExpression",
  KeyConditions: "KeyConditionExpression",
  QueryFilter: "FilterExpression",
  ScanFilter: "FilterExpression",
});

export function isEditorOperation(name: string): name is EditorOperationName {
  return Object.hasOwn(EDITOR_OPERATIONS, name);
}
