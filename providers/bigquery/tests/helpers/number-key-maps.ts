/**
 * The child a test starts under Node with a small heap: it reads very many structs with a number as the name of their
 * member, and prints how many they are and the last one as a line of JSON.
 */
import { decodeCell } from "../../src/transport";

const STRUCTS = 20_000;
const struct = '{"v":{"f":[{"v":"1"}]}}';
const sent: unknown = JSON.parse(`[${`${struct},`.repeat(STRUCTS - 1)}${struct}]`);

const structs = decodeCell(
  { name: "structs", type: "RECORD", mode: "REPEATED", fields: [{ name: "1000", type: "INTEGER" }] },
  sent,
) as unknown[];

process.stdout.write(JSON.stringify({ structs: structs.length, last: structs.at(-1) }));
