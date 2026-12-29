/** The requests Studio writes for a table: each is one the package takes, and names that table. */
import { describe, expect, test } from "bun:test";
import { msaccessCountRequest, msaccessSelectRequest, msaccessTableRequest } from "../../src/functions";
import { readRequest } from "../../src/request";

const NAMES = ["Orders", "Say \"hi\" \\ 'now'", "Çağrı 漢字", "a\u202eb\u200bc\u2028d", ""];
const column = (name: string, type = "Byte") => ({ name, type });

test("each names the table, whatever its name holds", () => {
  for (const table of NAMES) {
    expect(readRequest(msaccessTableRequest([table]))).toEqual({ kind: "read", table, columns: null, where: [] });
    expect(readRequest(msaccessCountRequest([table]))).toEqual({ kind: "count", table, where: [] });
    expect(readRequest(msaccessSelectRequest([table], [column(table)]))).toMatchObject({ table, columns: [table] });
    for (const written of [msaccessTableRequest, msaccessCountRequest]) {
      expect(written([table])).not.toMatch(/[\u200b\u202e\u2028]/);
    }
  }
});

describe("the written read", () => {
  test("is as a person would write it", () => {
    expect(msaccessTableRequest(["Orders"])).toBe('{"read": "Orders"}');
    expect(msaccessSelectRequest(["Orders"], [column("Id"), column("City")])).toBe(
      '{\n  "read": "Orders",\n  "columns": ["Id", "City"]\n}',
    );
  });

  test("names the first 20 columns that can be read, each once", () => {
    const columns = [
      column("Total", "Calculated"),
      column("Files", "Attachment or several values"),
      column("c0"),
      ...Array.from({ length: 30 }, (_, at) => column(`c${at}`)),
    ];
    const request = readRequest(msaccessSelectRequest(["Orders"], columns));
    expect(request).toMatchObject({ columns: Array.from({ length: 20 }, (_, at) => `c${at}`) });
  });

  test("names none where the tree holds none, or none that can be read", () => {
    expect(msaccessSelectRequest(["Orders"])).toBe('{"read": "Orders"}');
    expect(msaccessSelectRequest(["Orders"], [column("Total", "Calculated")])).toBe('{"read": "Orders"}');
  });
});
