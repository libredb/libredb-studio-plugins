/**
 * The child a test starts under Node with a small heap: it reads very many rows with a number as the name of their
 * member, and prints how many they are and the last one as a line of JSON.
 */
import { shapeJsonlBody } from "../../src/sql-results";

const ROWS = 20_000;

const { rows } = shapeJsonlBody('{"1000":1}\n'.repeat(ROWS), { rowCut: ROWS, cellBudget: ROWS });

process.stdout.write(JSON.stringify({ rows: rows.length, last: rows.at(-1) }));
