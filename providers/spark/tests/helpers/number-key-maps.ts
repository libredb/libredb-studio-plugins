/**
 * The child a test starts under Node with a small heap: it reads a row whose one cell is a list of very many maps with a
 * number as their key, and prints how many they are and the last one as a line of JSON.
 */
import { readIpcColumns } from "../../src/arrow";
import { columnsFromArrow } from "../../src/schema";
import { cellValue } from "../../src/values";
import { columnsStream } from "./spark-ipc";

const MAPS = 20_000;
const each = Array.from({ length: MAPS }, () => 1000);

const read = readIpcColumns(
  columnsStream([
    {
      name: "maps",
      kind: "list",
      offsets: [0, MAPS],
      child: {
        name: "element",
        kind: "map",
        offsets: Array.from({ length: MAPS + 1 }, (_, index) => index),
        keys: { name: "key", kind: "int32", values: each },
        items: { name: "value", kind: "int32", values: each },
      },
    },
  ]),
);
const maps = cellValue(columnsFromArrow(read)[0]!, read.columns[0]!, 0) as unknown[];

process.stdout.write(JSON.stringify({ maps: maps.length, last: maps.at(-1) }));
