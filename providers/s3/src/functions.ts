/**
 * The record's function table: the functions the s3 engine's manifest names, the two readers of the s3api language's
 * data, the agent's request reader (`language.ts`) and the confirmation reader (`confirmation.ts`), and its dialect's
 * three request
 * functions, the tree click's, Generate Command's and the row action's, which are the console's generators
 * (`console/generators.ts`): each reads the one-segment path Studio hands it and none reads the columns or the scope.
 * Studio's host calls a function of the table on its server, never through the record.
 */
import { s3Confirmation } from "./confirmation";
import { s3RowActionQuery, s3SelectQuery, s3TableQuery } from "./console/generators";
import { readS3apiAgentRequest } from "./language";

export const S3_FUNCTIONS = {
  s3: {
    s3apiAgentRequest: readS3apiAgentRequest,
    s3Confirmation,
    s3TableQuery,
    s3SelectQuery,
    s3RowActionQuery,
  },
};
