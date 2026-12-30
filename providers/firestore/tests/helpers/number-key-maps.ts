/**
 * The child a test starts under Node with a small heap: it decodes a document whose one field holds very many maps with a
 * number as their key, and prints how many they are and the last one as a line of JSON.
 */
import { decodeFields } from "../../src/values";

const MAPS = 20_000;
const map = '{"mapValue":{"fields":{"1000":{"integerValue":"1"}}}}';
const fields = JSON.parse(`{"maps":{"arrayValue":{"values":[${`${map},`.repeat(MAPS - 1)}${map}]}}}`);

const { maps } = decodeFields(fields, { projectId: "demo", databaseId: "(default)" }) as { maps: unknown[] };

process.stdout.write(JSON.stringify({ maps: maps.length, last: maps.at(-1) }));
