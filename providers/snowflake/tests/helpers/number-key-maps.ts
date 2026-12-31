/**
 * The child a test starts under Node with a small heap: it reads very many rows with a number as the name of their
 * member, and prints how many they are and the last one as a line of JSON.
 */
import { decodeRows } from "../../src/decode";

const ROWS = 20_000;
const sent = JSON.parse(`[${'["1"],'.repeat(ROWS - 1)}["1"]]`) as string[][];

const rows = decodeRows([{ name: "1000", type: "text", precision: null, scale: null, length: null }], sent);

process.stdout.write(JSON.stringify({ rows: rows.length, last: rows.at(-1) }));
