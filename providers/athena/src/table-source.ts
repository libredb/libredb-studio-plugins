/**
 * A table's or a view's source: the catalog's own description of it, as JSON. The statement that makes it is the
 * answer of SHOW CREATE, which is a statement: it writes a result to S3 and takes one of the account's places, so it is
 * left to the user.
 */
import {
  applySourceBound,
  indentedJson,
  type ObjectSourceDocument,
  SOURCE_CHARACTER_LIMIT,
} from "@libredb/provider-sdk/calls";
import { describeTable, type TreeScope } from "./objects";

export async function readSource(
  scope: TreeScope,
  path: readonly string[],
  kind: string,
): Promise<ObjectSourceDocument> {
  const table = await describeTable(scope, path);
  const statement = kind === "view" ? "SHOW CREATE VIEW" : "SHOW CREATE TABLE";
  return {
    path,
    kind,
    parts: [
      {
        id: "description",
        label: "Description",
        ...applySourceBound(indentedJson(table), SOURCE_CHARACTER_LIMIT),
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
