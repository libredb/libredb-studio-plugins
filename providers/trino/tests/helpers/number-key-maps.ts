/**
 * The child a test starts under Node with a small heap: it reads a cell of very many maps from a number to a number,
 * 1 MB of text as Presto sends them, and prints how many they are and the last one as a line of JSON.
 */
import { rowReader } from "../../src/containers";
import { type } from "./presto-coordinator";

const MAPS = 65_000;
const read = rowReader([type("array", type("map", type("integer"), type("integer")))])!;

const [maps] = read([JSON.stringify(Array.from({ length: MAPS }, () => '{"1000":1}'))], new Set()) as [unknown[]];
process.stdout.write(JSON.stringify({ maps: maps.length, last: maps.at(-1) }));
