/**
 * Records as columns and cells. The forms are those of the REST guide's page on a query and of the SOQL reference's
 * pages on relationships, aliases and COUNT(); a parent that is null is a plain null there.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { createColumns } from "../../src/columns";
import { type Connected, connect, records } from "../helpers/run";
import type { Query } from "../helpers/fake-salesforce";

let connected: Connected | undefined;
afterEach(async () => {
  expect(connected?.server.unknown ?? []).toEqual([]);
  await connected?.close();
  connected = undefined;
});

const S = "SELECT Name, Owner.Name, Owner.Email FROM Account";
const of = (type: string, fields: object) => ({
  attributes: { type, url: `/services/data/v67.0/sobjects/${type}/1` },
  ...fields,
});

async function answered(statement: string, query: Query) {
  connected = await connect({ queries: { [statement]: query } });
  return connected.read(statement);
}

/** An answer in Salesforce's words, whose numbers are written as `text` has them. */
const raw = (text: string): Query => ({
  answer: { body: `{"totalSize":1,"done":true,"records":[{"attributes":{"type":"A","url":"/x"},${text}}]}` },
});

describe("a parent", () => {
  const owner = of("User", { Name: "Ann", Email: "ann@example.org" });

  test("stands under its name, up to five levels, without its attributes", async () => {
    const deep = of("A", { B: of("B", { C: of("C", { D: of("D", { E: of("E", { Name: "x" }) }) }) }) });
    const statement = "SELECT A.B.C.D.E.Name FROM Contact";
    const { columns, rows } = await answered(statement, { records: [of("Contact", { A: deep })] });
    expect({ columns, rows }).toEqual({ columns: ["A.B.C.D.E.Name"], rows: [{ "A.B.C.D.E.Name": "x" }] });
  });

  test.each([
    ["the first row", [null, owner]],
    ["the middle", [owner, null, owner]],
    ["every row", [null, null]],
  ])("that is null in %s has the fields that were asked for", async (_where, owners) => {
    const { columns, rows } = await answered(S, {
      records: owners.map((Owner, at) => of("Account", { Name: `n${at}`, Owner })),
    });
    expect(columns).toEqual(["Name", "Owner.Name", "Owner.Email"]);
    expect(rows).toEqual(
      owners.map((each, at) => ({
        Name: `n${at}`,
        "Owner.Name": each === null ? null : "Ann",
        "Owner.Email": each === null ? null : "ann@example.org",
      })),
    );
  });

  test("that is null higher up has them too, whatever case and alias they are written in", async () => {
    const statement = "SELECT a.owner.MANAGER.name, a.owner.id FROM Account a";
    const { columns, rows } = await answered(statement, {
      records: [
        of("Account", { Owner: null }),
        of("Account", { Owner: of("User", { Manager: null, Id: "005" }) }),
        of("Account", { Owner: of("User", { Manager: of("User", { Name: "Bo" }), Id: "006" }) }),
      ],
    });
    expect(columns).toEqual(["owner.MANAGER.name", "owner.id"]);
    expect(rows.map((row) => Object.values(row))).toEqual([
      [null, null],
      [null, "005"],
      ["Bo", "006"],
    ]);
  });

  test("that nobody can place is a column of its own", async () => {
    const { columns, rows } = await answered("SELECT TYPEOF What WHEN Account THEN Phone END FROM Event", {
      records: [of("Event", { What: null }), of("Event", { What: of("Account", { Phone: "1" }) })],
    });
    expect(columns).toEqual(["What", "What.Phone"]);
    expect(rows).toEqual([{ What: null }, { "What.Phone": "1" }]);
  });
});

test("TYPEOF brings the columns of each kind of parent as they come", async () => {
  const { columns, rows } = await answered(
    "SELECT TYPEOF What WHEN Account THEN Phone WHEN Opportunity THEN Amount END FROM Event",
    {
      records: [
        of("Event", { What: of("Account", { Phone: "1" }) }),
        of("Event", { What: of("Opportunity", { Amount: 5 }) }),
      ],
    },
  );
  expect(columns).toEqual(["What.Phone", "What.Amount"]);
  expect(rows).toEqual([{ "What.Phone": "1" }, { "What.Amount": 5 }]);
});

test("a child query is a list of its records, and one that was cut short is said once", async () => {
  const child = (LastName: string) => of("Contact", { LastName, Account: of("Account", { Name: "A" }) });
  const { rows } = await answered("SELECT Name, (SELECT LastName, Account.Name FROM Contacts) FROM Account", {
    records: [
      of("Account", { Name: "a", Contacts: { totalSize: 1, done: true, records: [child("X")] } }),
      of("Account", { Name: "b", Contacts: null }),
      ...["c", "d"].map((Name) =>
        of("Account", {
          Name,
          Contacts: { totalSize: 900, done: false, nextRecordsUrl: "/x", records: [child("Y"), child("Z")] },
        }),
      ),
      of("Account", { Name: "e", Contacts: { totalSize: 0, done: true, records: [] } }),
    ],
  });
  const contact = (LastName: string) => ({ LastName, Account: { Name: "A" } });
  expect(rows.map(({ Contacts }) => Contacts)).toEqual([
    [contact("X")],
    null,
    [contact("Y"), contact("Z")],
    [contact("Y"), contact("Z")],
    [],
  ]);
  expect(connected?.said()).toEqual([
    "In 2 rows not all child records are shown. Query the child object itself to read them.",
  ]);
});

test("a child query inside a child query is a list of its records too, null where there is none", async () => {
  const contact = (LastName: string, Tasks: unknown) => of("Contact", { LastName, Tasks });
  const task = of("Task", { Subject: "call", attributes__c: null });
  const { rows } = await answered("SELECT (SELECT LastName, (SELECT Subject FROM Tasks) FROM Contacts) FROM Account", {
    records: [
      of("Account", {
        Contacts: {
          totalSize: 3,
          done: true,
          records: [
            contact("X", { totalSize: 1, done: true, records: [task] }),
            contact("Y", null),
            contact("Z", { totalSize: 0, done: true, records: [] }),
          ],
        },
      }),
      // What has attributes is a record, whatever its fields are called.
      of("Account", { Contacts: { totalSize: 1, done: true, records: [of("Contact", { done: true, records: 5 })] } }),
    ],
  });
  expect(rows.map(({ Contacts }) => Contacts)).toEqual([
    [
      { LastName: "X", Tasks: [{ Subject: "call", attributes__c: null }] },
      { LastName: "Y", Tasks: null },
      { LastName: "Z", Tasks: [] },
    ],
    [{ done: true, records: 5 }],
  ]);
});

test("an alias called done or records is no list that was cut short", async () => {
  const { rows } = await answered("SELECT IsDeleted done, COUNT(Id) records FROM Account GROUP BY IsDeleted", {
    records: [of("AggregateResult", { done: false, records: 3 })],
  });
  expect(rows).toEqual([{ done: false, records: 3 }]);
  expect(connected?.said()).toEqual([]);
});

test("a document of a parent six levels up is not opened, since a path of SOQL ends at the fifth", async () => {
  const six = ["F", "E", "D", "C", "B", "A"].reduce<object>((inner, name) => ({ [name]: of(name, inner) }), {
    Name: "x",
  });
  const { columns, rows } = await answered("SELECT A.Name FROM Contact", { records: [of("Contact", six)] });
  expect({ columns, rows }).toEqual({ columns: ["A.B.C.D.E.F"], rows: [{ "A.B.C.D.E.F": { Name: "x" } }] });
});

test("an address and a location are documents, with the numbers and nulls they have", async () => {
  const BillingAddress = { city: "Ulm", geocodeAccuracy: null, latitude: 48.4, street: "1\r\n2" };
  const { rows } = await answered("SELECT BillingAddress, L__c FROM Account", {
    records: [
      of("Account", { BillingAddress, L__c: { latitude: 1.5, longitude: -2 } }),
      of("Account", { BillingAddress: null, L__c: null }),
    ],
  });
  expect(rows).toEqual([
    { BillingAddress, L__c: { latitude: 1.5, longitude: -2 } },
    { BillingAddress: null, L__c: null },
  ]);
});

test("a number keeps its digits, and everything else is what was sent", async () => {
  const { rows } = await answered(
    "SELECT FIELDS(ALL) FROM A LIMIT 1",
    raw(
      '"a":9223372036854775807,"b":123456789012345678.12,"c":1.0E7,"d":19.90,"e":true,"f":"2026-12-30T10:00:00.000+0000","g":"A;B","h":"00Dx0000000abcdEAA","i":{"n":9223372036854775807}',
    ),
  );
  expect(rows).toEqual([
    {
      a: "9223372036854775807",
      b: "123456789012345678.12",
      c: 10_000_000,
      d: 19.9,
      e: true,
      f: "2026-12-30T10:00:00.000+0000",
      g: "A;B",
      h: "00Dx0000000abcdEAA",
      i: { n: "9223372036854775807" },
    },
  ]);
});

test("a name that comes twice in a record is two columns", async () => {
  const { columns, rows } = await answered("SELECT Name, name FROM A", raw('"Name":"x","name":"y"'));
  expect({ columns, rows }).toEqual({ columns: ["Name", "name (2)"], rows: [{ Name: "x", "name (2)": "y" }] });
});

test("a field called attributes whose value is a text is a field", async () => {
  const { rows } = await answered("SELECT x FROM A", {
    records: [
      { attributes: { type: "A" }, x: 1 },
      { attributes: "a text", x: 2 },
    ],
  });
  expect(rows).toEqual([{ x: 1 }, { x: 2, attributes: "a text" }]);
});

test("aggregates keep the names Salesforce gives them", async () => {
  const { columns, rows } = await answered("SELECT Name n, MAX(Amount), COUNT(Id) FROM O GROUP BY Name", {
    records: [{ attributes: { type: "AggregateResult" }, n: "x", expr0: 5, expr1: 2 }],
  });
  expect({ columns, rows }).toEqual({ columns: ["n", "expr0", "expr1"], rows: [{ n: "x", expr0: 5, expr1: 2 }] });
});

test("COUNT() is one row", async () => {
  const { columns, rows, rowCount } = await answered("SELECT COUNT() FROM Account", { totalSize: 412 });
  expect({ columns, rows, rowCount }).toEqual({ columns: ["COUNT()"], rows: [{ "COUNT()": 412 }], rowCount: 1 });
});

test("a result without a row has the columns the statement names", async () => {
  const { columns, rows, rowCount } = await answered(
    "SELECT a.Id, Owner.Name, (SELECT Id FROM Contacts) FROM Account a",
    {
      records: [],
    },
  );
  expect({ columns, rows, rowCount }).toEqual({ columns: ["Id", "Owner.Name", "Contacts"], rows: [], rowCount: 0 });
});

test("a field that later records alone have is a column from there on", async () => {
  const later = [...records(1_500), of("Account", { Id: "x", Extra__c: 1 }), ...records(3)];
  const { columns, rows } = await answered("SELECT Id, Name FROM Account", { records: later });
  expect(columns).toEqual(["Id", "Name", "Extra__c"]);
  expect(rows).toHaveLength(1_504);
  expect(rows[1_500]).toEqual({ Id: "x", Extra__c: 1 });
  expect(rows[1_501]).toEqual({ Id: "001000000000000000", Name: "name 0" });
});

test("5,000 columns are taken and one more is refused", () => {
  const wide = (count: number) =>
    JSON.stringify(Object.fromEntries(Array.from({ length: count }, (_, at) => [`f${at}`, at])));
  const columns = createColumns([]);
  columns.add(wide(5_000));
  expect(columns.names()).toHaveLength(5_000);
  expect(() => columns.add(wide(5_001))).toThrow("This result has more than 5,000 columns. Select fewer fields.");
});

test("a row whose lists hold too many values keeps them as the text that was sent", async () => {
  const list = Array.from({ length: 600_000 }, () => 1);
  const statement = "SELECT Many__c, Id FROM A";
  const { rows, warnings } = await answered(statement, { records: [of("A", { Many__c: list, Id: "1" })] });
  expect(warnings).toEqual([expect.stringContaining("Many__c")]);
  expect(rows[0]).toEqual({ Many__c: JSON.stringify(list), Id: "1" });
});

describe("an answer that is no result of a query", () => {
  test.each([
    ["a list", "[]"],
    ["no records", '{"totalSize":1,"done":true}'],
    ["records that are no list", '{"totalSize":1,"done":true,"records":{}}'],
    ["no done", '{"totalSize":0,"records":[]}'],
    ["a total that is no number", '{"totalSize":"1","done":true,"records":[]}'],
    ["a total with a part of one", '{"totalSize":1.5,"done":true,"records":[]}'],
    ["a total below nothing", '{"totalSize":-1,"done":true,"records":[]}'],
    ["a record that is no object", '{"totalSize":1,"done":true,"records":[7]}'],
    ["a record cut in half", '{"totalSize":1,"done":true,"records":[{"Id":}]}'],
    ["a page", "<html></html>"],
    ["nothing", ""],
  ])("%s", async (_what, body) => {
    const statement = "SELECT Id FROM Account";
    await expect(answered(statement, { answer: { body } })).rejects.toThrow(
      "The address did not answer as the Salesforce API does.",
    );
  });
});
