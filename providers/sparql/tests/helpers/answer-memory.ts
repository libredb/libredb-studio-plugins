/**
 * Reads one answer made of many small parts, and prints how it ended and how far the memory of the process went up
 * over it. It runs in a process of its own, with the package's readers as a module on its standard input and the name
 * of the answer as its argument.
 */
import { readFileSync } from "node:fs";

interface Readers {
  readonly AnswerRows: new (
    body: { read(): Promise<Buffer | null>; close(): void },
    parser: unknown,
    page: object,
  ) => { begin(): Promise<void>; next(): Promise<{ readonly rows: readonly unknown[]; readonly done: boolean }> };
  bindingsParser(): unknown;
  triplesParser(): unknown;
  rowsOfText(text: string, most: number): readonly unknown[];
}
const { AnswerRows, bindingsParser, triplesParser, rowsOfText } = (await import(readFileSync(0, "utf8"))) as Readers;

const MIB = 1_048_576;
const HEAD = '{"head":{"vars":["n"]},"results":{"bindings":[';
/** `piece` again and again, `bytes` of it, in parts of 64 KiB. */
function* many(piece: (at: number) => string, bytes: number, front = "", end = ""): Generator<Buffer> {
  let text = front;
  for (let at = 0, sent = 0; sent < bytes; at += 1) {
    const next = piece(at);
    text += next;
    sent += next.length;
    if (text.length < 65_536) continue;
    yield Buffer.from(text);
    text = "";
  }
  yield Buffer.from(text + end);
}
const ROW = 15.9 * MIB;
const JSON_ANSWERS: Readonly<Record<string, () => Generator<Buffer>>> = {
  "a row of empty values": () => many((at) => `${at === 0 ? "" : ","}"v${at}":{}`, ROW, `${HEAD}{`, "}]}}"),
  "a row of empty lists": () => many((at) => (at === 0 ? "[]" : ",[]"), ROW, `${HEAD}{"n":[`, "]}]}}"),
  "a row of numbers": () => many((at) => (at === 0 ? "1" : ",1"), ROW, `${HEAD}{"n":[`, "]}]}}"),
  "a row that nests": () => many(() => '{"a":', ROW, `${HEAD}{"n":`),
  "rows of nothing": () => many((at) => (at === 0 ? "{}" : ",{}"), 16 * MIB, HEAD, "]}}"),
  "a text of escapes": () => many(() => "\\u0041", ROW, `${HEAD}{"n":{"type":"literal","value":"`, '"}}]}}'),
  "a million names": () => many((at) => `${at === 0 ? "" : ","}"v"`, 3.9 * MIB, '{"head":{"vars":[', "]}}"),
  "a million links": () =>
    many(
      (at) => (at === 0 ? "{}" : ",{}"),
      3.9 * MIB,
      '{"head":{"link":[',
      '],"vars":["n"]},"results":{"bindings":[]}}',
    ),
};
const LINE_ANSWERS: Readonly<Record<string, () => Generator<Buffer>>> = {
  "a term that nests": () => many(() => "<<( ", ROW, "<urn:a> <urn:b> ", " .\n"),
  "a line of escapes": () => many(() => "\\u0041", ROW, '<urn:a> <urn:b> "', '" .\n'),
  "a line of backslashes": () => many(() => "\\\\", ROW, '<urn:a> <urn:b> "', '" .\n'),
  "a line of blanks": () => many(() => " ", ROW, "<urn:a>", "<urn:b> 1 .\n"),
  "blank lines": () => many(() => "\n", 16 * MIB),
  "lines of remarks": () => many(() => "#\n", 16 * MIB),
  "short lines": () => many(() => "_:a <b> _:c .\n", 16 * MIB),
};
const LISTS: Readonly<Record<string, () => Generator<Buffer>>> = {
  "a million groups": () => many((at) => (at === 0 ? "{}" : ",{}"), 3.9 * MIB, '{"results":{"bindings":[', "]}}"),
};

const wanted = process.argv[2] as string;
const before = process.resourceUsage().maxRSS;
let rows = 0;
let said = "";
try {
  const list = LISTS[wanted];
  if (list === undefined) {
    const parts = (JSON_ANSWERS[wanted] ?? LINE_ANSWERS[wanted])!();
    const body = { read: async () => (parts.next().value as Buffer | undefined) ?? null, close: () => undefined };
    const parser = JSON_ANSWERS[wanted] === undefined ? triplesParser() : bindingsParser();
    const answer = new AnswerRows(body, parser, { offset: 0, limit: Infinity, words: (words: string) => words });
    await answer.begin();
    for (let done = false; !done;) {
      const batch = await answer.next();
      rows += batch.rows.length;
      done = batch.done;
    }
  } else rows = rowsOfText(Buffer.concat([...list()]).toString("utf8"), 1_001).length;
} catch (error) {
  if ((error as Error).name !== "SparqlError") throw error;
  said = (error as Error).message;
}
const grown = Math.round((process.resourceUsage().maxRSS - before) / 1_024);
console.log(JSON.stringify({ rows, said, grown }));
