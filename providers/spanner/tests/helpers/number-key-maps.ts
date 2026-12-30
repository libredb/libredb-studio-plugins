/**
 * The child a test starts under Node with a small heap: it reads very many structs with a number as the name of their
 * member, and prints how many they are and the last one as a line of JSON.
 */
import { valueOf } from "../../src/values";

const STRUCTS = 20_000;
const sent = JSON.parse(`[${'["1"],'.repeat(STRUCTS - 1)}["1"]]`) as string[][];
const element = { code: "STRUCT", fields: [{ name: "1000", type: { code: "INT64" } }] };

const structs = valueOf({ code: "ARRAY", element }, sent) as unknown[];

process.stdout.write(JSON.stringify({ structs: structs.length, last: structs.at(-1) }));
