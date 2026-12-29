/**
 * A table's or a view's source: the catalog's own description of it, as JSON. The statement that makes it is the
 * answer of SHOW CREATE, which is a statement: it writes a result to S3 and takes one of the account's places, so it is
 * left to the user.
 */
import { applySourceBound, type ObjectSourceDocument, SOURCE_CHARACTER_LIMIT } from "@libredb/provider-sdk/calls";
import { describeTable, type TreeScope } from "./objects";

/** Whether `json`, which has no space between its values, stays within the bound once it is indented by two. */
function indentedFits(json: string): boolean {
  let length = json.length;
  if (length > SOURCE_CHARACTER_LIMIT) return false;
  let depth = 0;
  // A text in quotes, two brackets with nothing between them, or one character that ends or starts a line.
  for (const [each] of json.matchAll(/"[^"\\]*(?:\\.[^"\\]*)*"|\[\]|\{\}|[[\]{},:]/g)) {
    if (each === "[" || each === "{") depth += 1;
    else if (each === "]" || each === "}") depth -= 1;
    else if (each === ":") length += 1;
    if (each.length === 1 && each !== ":") length += 1 + 2 * depth;
    if (length > SOURCE_CHARACTER_LIMIT) return false;
  }
  return true;
}

export async function readSource(
  scope: TreeScope,
  path: readonly string[],
  kind: string,
): Promise<ObjectSourceDocument> {
  const table = await describeTable(scope, path);
  const json = JSON.stringify(table);
  const statement = kind === "view" ? "SHOW CREATE VIEW" : "SHOW CREATE TABLE";
  return {
    path,
    kind,
    parts: [
      {
        id: "description",
        label: "Description",
        ...applySourceBound(indentedFits(json) ? JSON.stringify(table, null, 2) : json, SOURCE_CHARACTER_LIMIT),
        language: "json",
        form: "partial",
        origin: "rendered",
      },
      {
        id: "statement",
        label: "Statement",
        unavailable: `The description is Athena's own. ${statement} in the editor answers the statement.`,
        statement: true,
      },
    ],
  };
}
