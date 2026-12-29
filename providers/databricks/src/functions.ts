/** The functions the manifest names, which Studio calls on its server and never through the record. */
import { pasteReader } from "./paste";
import { databricksLiteral } from "./sql-writing";

export const DATABRICKS_FUNCTIONS = Object.freeze({
  databricks: Object.freeze({ pasteReader, databricksLiteral }),
});
