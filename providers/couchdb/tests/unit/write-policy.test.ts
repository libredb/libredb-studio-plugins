/** The gate in front of the editor's text: every write is stopped on a read-only connection, and no read is. */
import { expect, test } from "bun:test";
import { OPERATIONS } from "../../src/operations";
import { readRequest } from "../../src/request";
import { refuseWrite } from "../../src/write-policy";
import { CHANGES, MAKES, READS } from "../helpers/statements";

const gate = (text: string, readOnly: boolean) => {
  const request = readRequest(text);
  if ("refusal" in request) throw new Error(request.refusal);
  return refuseWrite(request, readOnly);
};

test("every operation of the table is one the tests know as a read or a write", () => {
  const writing = new Set(
    [...MAKES, ...CHANGES.map(([, text]) => text)].map((text) => Object.keys(JSON.parse(text))[0]),
  );
  const names = Object.entries(OPERATIONS);
  expect(new Set(names.flatMap(([name, { writes }]) => (writes ? [name] : [])))).toEqual(writing as Set<string>);
  expect(names.flatMap(([name, { writes }]) => (writes ? [] : [name]))).toEqual(Object.keys(READS));
});

test("a read passes either way", () => {
  for (const text of Object.values(READS)) {
    expect(gate(text, false)).toBeUndefined();
    expect(gate(text, true)).toBeUndefined();
  }
});

test("a write passes only where the connection may write", () => {
  for (const text of [...MAKES, ...CHANGES.map(([, each]) => each)]) {
    expect(gate(text, false)).toBeUndefined();
    expect(gate(text, true)).toEndWith(
      "writes, and this connection is read-only: turn off Read-only in its settings to write. Nothing was sent.",
    );
  }
});
