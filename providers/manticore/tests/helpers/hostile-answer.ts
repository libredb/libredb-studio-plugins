/**
 * An answer too large or too deep, read in a process of its own: a reader without its bounds ends this process, which
 * has little memory, and not the tests'. Its argument is the case; it prints what the reader said.
 */
import { readAnswer } from "../../src/answer";

const HEAD = '[{"columns":[{"a":{"type":"long"}}],"data":[';
const repeated = (text: string, times: number): string => text.repeat(times);
const CASES: Readonly<Record<string, () => string>> = {
  "too many small rows": () => `${HEAD}${repeated("{},", 1_100_000)}{}],"total":1,"error":""}]`,
  // The rows of every result count together.
  "too many rows in two results": () =>
    `${HEAD}${repeated("{},", 600_000)}{}],"total":1,"error":""},${HEAD.slice(1)}${repeated("{},", 600_000)}{}],"total":1,"error":""}]`,
  "as many small rows as are read": () => `${HEAD}${repeated("{},", 1_099_999)}{}],"total":1,"error":""}]`,
  "too many rows": () =>
    `[{"columns":[${repeated('{"a":{"type":"long"}},', 49)}{"a":{"type":"long"}}],"data":[${repeated("{},", 100_000)}{}],"total":1,"error":""}]`,
  // The first result leaves room for 10,000 cells more.
  "too many rows without a column": () =>
    `[{"columns":[${repeated('{"a":{"type":"long"}},', 9_999)}{"a":{"type":"long"}}],"data":[${repeated("{},", 498)}{}],"total":1,"error":""},{"columns":[],"data":[${repeated("[],", 10_000)}[]],"total":1,"error":""}]`,
  "too many rows by width": () =>
    `[{"columns":[${repeated('{"a":{"type":"long"}},', 9_999)}{"a":{"type":"long"}}],"data":[${repeated("{},", 600)}{}],"total":1,"error":""}]`,
  "too many columns": () => `[{"columns":[${repeated('{"a":{"type":"long"}},', 10_001)}`,
  "too many results": () => `[${repeated('{"total":0,"error":""},', 101)}{"total":0,"error":""}]`,
  "brackets in brackets": () => `[{"other":${repeated("[", 1_048_576)}`,
  "objects in objects": () => `{"other":${repeated('{"a":', 200_000)}`,
  "a word without an end": () => `${HEAD}{"a":${repeated("1", 8_000_000)}`,
  "backslashes without an end": () => `${HEAD}{"a":"${repeated("\\", 8_000_000)}`,
  "spaces without an end": () => `[${repeated(" ", 8_000_000)}`,
};

try {
  const answer = readAnswer((CASES[process.argv[2] as string] as () => string)());
  process.stdout.write("sets" in answer ? `read ${answer.sets[0]?.rows.length} rows` : `read ${answer.error}`);
} catch (error) {
  process.stdout.write((error as Error).message);
}
