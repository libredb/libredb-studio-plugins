/**
 * The child a test starts under Node with a small heap: it reads a cell with very many documents whose one member has a
 * number as its name, and prints how many they are and the last one as a line of JSON.
 */
import { valueOf } from "../../src/json-text";
import { documentOf } from "../../src/records";

const text = `[${Array.from({ length: 20_000 }, () => '{"1000":1000}').join(",")}]`;
const documents = valueOf(text, documentOf) as unknown[];

process.stdout.write(JSON.stringify({ documents: documents.length, last: documents.at(-1) }));
