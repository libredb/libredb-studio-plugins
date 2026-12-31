/**
 * The child a test starts under Node with a small heap: it reads an answer whose one cell holds very many maps of a
 * number to a float, 1 MB of text, and prints how many they are and the last one as a line of JSON.
 */
import { readInParts } from "../../src/results";
import { answerInParts } from "./scripted-server";

const MAPS = 69_000;
const cell = `[${'{"1000":"inf"},'.repeat(MAPS - 1)}{"1000":"inf"}]`;
const text = `{"meta":[{"name":"m","type":"Array(Map(UInt16, Float64))"}],"data":[[${cell}]]}`;
const header = (name: string) => (name === "x-clickhouse-format" ? "JSONCompact" : undefined);

const { rows } = await readInParts(answerInParts({ status: 200, header, text }), true);

const maps = rows[0]![0] as unknown[];
process.stdout.write(JSON.stringify({ maps: maps.length, last: maps.at(-1) }));
