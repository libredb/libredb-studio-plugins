/**
 * The package under Node.js, as Studio's released image runs it, beside the Bun this suite runs under: the built
 * bundle, which can show which hosts it asks for and nothing more, and the same source on the scripted server, which
 * reads, stops, and is refused answers that would cost it its memory.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { buildPackage } from "../../build-steps.mjs";
import { number, text } from "../helpers/cells";
import { SPREADSHEET_ID } from "../helpers/credentials";
import { type FakeGoogle, fakeGoogle, spreadsheetOf } from "../helpers/fake-google-sheets";
import { type NodeChild, nodeChild } from "../helpers/node-child";

const BOUND_MS = 120_000;
const MIB = 1_048_576;
/** Answers that end the read before they are parsed or whole, by the rectangle's column. */
const ANSWERS: Readonly<Record<string, () => string>> = {
  B: () => `{"spreadsheetId":"${SPREADSHEET_ID}","sheets":[${"0,".repeat(7 * MIB)}0]}`,
  C: () => `{"sheets":${"[".repeat(7 * MIB)}`,
  D: () => `{"sheets":"${"x".repeat(33 * MIB)}"}`,
};

let child: NodeChild;
let google: FakeGoogle;
beforeAll(async () => {
  child = await nodeChild();
  await buildPackage({ outdir: path.join(child.directory, "out"), metafile: undefined });
  google = await fakeGoogle(
    spreadsheetOf({
      id: 0,
      title: "Large",
      rows: 9_000,
      columns: 20,
      make: (row, column) => (row === 0 ? text(`c${column + 1}`) : number(row)),
    }),
  );
  google.instead = ({ ranges }) => {
    const column = /!([A-Z])9:/.exec(ranges.at(-1) ?? "")?.[1] ?? "";
    if (column === "E") return "hang";
    const body = ANSWERS[column]?.();
    return body === undefined ? undefined : { status: 200, body };
  };
}, BOUND_MS);
afterAll(async () => {
  await google.close();
  child.remove();
});

test(
  "the built bundle loads and asks the egress service for Google's two names alone",
  async () => {
    const bundle = JSON.stringify(pathToFileURL(path.join(child.directory, "out", "dist", "index.mjs")).href);
    const printed = await child.run(`
const { default: record } = await import(${bundle});
const asked = [];
const held = { lookup: (host) => { asked.push(host); return (name, options, callback) => callback(new Error("held here")); } };
await said(record.impl.open({ ...opening(), socketEgress: held }));
console.log(JSON.stringify({ bun: process.versions.bun ?? null, asked: [...new Set(asked)].sort() }));`);
    expect(printed).toEqual({ bun: null, asked: ["oauth2.googleapis.com", "sheets.googleapis.com"] });
  },
  BOUND_MS,
);

test(
  "the source reads and stops, and refuses answers that cost too much",
  async () => {
    const printed = await child.run(`
const origin = { scheme: "http", host: "127.0.0.1", port: ${google.port} };
const record = impl({ tokenOrigin: origin, apiOrigin: origin });
const { handle } = await record.open(opening());
const read = async (request, runId) => {
  const { results: [source] } = await record.console.execute(handle, { statement: JSON.stringify(request), page: { unlimited: true }, runId }, call());
  let rows = 0;
  try {
    for (let done = false; !done;) {
      const batch = await source.next({ maxRows: 1000, maxBytes: 8000000, measure: () => 1 });
      rows += batch.rows.length;
      done = batch.done;
    }
  } finally {
    await source.close();
  }
  return rows;
};
const rows = await read({ sheet: "Large" });
const long = said(read({ sheet: "Large", cells: "E9:E9" }, "a"));
await new Promise((resolve) => setTimeout(resolve, 200));
const stopped = await record.console.cancel(handle, { runId: "a" }, call());
const refused = {};
for (const column of ["B", "C", "D"]) refused[column] = await said(read({ sheet: "Large", cells: column + "9:" + column + "9" }));
await record.close(handle, call());
console.log(JSON.stringify({ rows, long: await long, stopped, refused }));`);
    expect(printed).toEqual({
      rows: 8_999,
      long: "The request was cancelled.",
      stopped: { cancelled: true },
      refused: {
        B: expect.stringContaining("One row of this sheet is larger"),
        C: "The answer nests deeper than any answer of the Google Sheets API does.",
        D: expect.stringContaining("One row of this sheet is larger"),
      },
    });
  },
  BOUND_MS,
);
