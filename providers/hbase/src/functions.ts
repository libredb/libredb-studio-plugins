/** The command Studio writes for a table, and the package's function table. */
import { hbaseConfirmation } from "./confirmation";
import { fullName } from "./tables";

/** The first rows of the table at a path of the tree. No name of a table holds a quote or a backslash. */
const hbaseTableRequest = ([namespace = "", table = ""]: readonly string[]): string =>
  `scan '${fullName(namespace, table)}', {LIMIT => 50}`;

/** The package's function table, by engine id and by the name the manifest states. */
export const HBASE_FUNCTIONS = Object.freeze({
  hbase: Object.freeze({ hbaseTableRequest, hbaseConfirmation }),
});
