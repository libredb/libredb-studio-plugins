/**
 * The child a test starts under Node with a small heap: it reads very many objects with a number as the name of their
 * member, and prints how many they are and the last one as a line of JSON.
 */
import { cellOf } from "../../src/values";

const OBJECTS = 20_000;
const object = '{"value":"object","object":{"items":[{"key":"1000","value":{"value":"bool","bool":true}}]}}';
const values = JSON.parse(`[${`${object},`.repeat(OBJECTS - 1)}${object}]`);

const objects = cellOf({ value: "array", array: { values } }) as unknown[];

process.stdout.write(JSON.stringify({ objects: objects.length, last: objects.at(-1) }));
