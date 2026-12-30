/** One description as columns, foreign keys and source, by the members of the page on DescribeSObjectResult. */
import { expect, test } from "bun:test";
import { descriptionOf } from "../../src/description";
import { describing, field } from "../helpers/org";

test.each([
  [field("a", "string", { length: 255 }), "string(255)"],
  [field("a", "textarea", { length: 32_000 }), "textarea(32000)"],
  [field("a", "encryptedstring", { length: 175 }), "encryptedstring(175)"],
  [field("a", "currency", { precision: 18, scale: 2 }), "currency(18,2)"],
  [field("a", "double", { precision: 18, scale: 0, calculated: true }), "double(18,0) formula"],
  [field("a", "percent", { precision: 5, scale: 1 }), "percent(5,1)"],
  [field("a", "reference", { referenceTo: ["User"] }), "reference(User)"],
  [field("a", "reference", { referenceTo: ["A", "B", "C"] }), "reference(A, B, C)"],
  [field("a", "reference", { referenceTo: ["A", "B", "C", "D", "E"] }), "reference(A, B, C, and 2 more)"],
  [field("a", "reference"), "reference"],
  [field("a", "picklist", { length: 40 }), "picklist"],
  [field("a", "boolean", { calculated: true }), "boolean formula"],
])("a column's type: %#", (from, type) => {
  expect(descriptionOf(describing("A", { fields: [from] })).columns).toEqual([
    { name: "a", type, nullable: true, isPrimary: false },
  ]);
});

test("the id is the key, and only a reference to one object is a foreign key", () => {
  const { columns, foreignKeys } = descriptionOf(
    describing("Account", {
      fields: [
        field("Id", "id", { nillable: false }),
        field("OwnerId", "reference", { referenceTo: ["User"], nillable: false }),
        field("WhatId", "reference", { referenceTo: ["Account", "Opportunity"] }),
      ],
    }),
  );
  expect(columns.map(({ name, isPrimary, nullable }) => ({ name, isPrimary, nullable }))).toEqual([
    { name: "Id", isPrimary: true, nullable: false },
    { name: "OwnerId", isPrimary: false, nullable: false },
    { name: "WhatId", isPrimary: false, nullable: true },
  ]);
  expect(foreignKeys).toEqual([
    { columnName: "OwnerId", referencedTable: "User", referencedPath: ["User"], referencedColumn: "Id" },
  ]);
});

test("the source holds what a query's author needs, and nothing that is empty", () => {
  const { source } = descriptionOf(
    describing("Account", {
      childRelationships: [
        { relationshipName: "Contacts", childSObject: "Contact", field: "AccountId", cascadeDelete: false },
        { relationshipName: null, childSObject: "AccountChangeEvent", field: "x" },
      ],
      recordTypeInfos: [{ name: "Main", developerName: "Main", active: true, recordTypeId: "012" }],
      fields: [
        field("OwnerId", "reference", { referenceTo: ["User"], relationshipName: "Owner", inlineHelpText: "Who" }),
        field("Total__c", "double", { calculated: true, calculatedFormula: "a + b", inlineHelpText: null }),
        field("Rating", "picklist", {
          picklistValues: [{ value: "Hot", label: "Hot!", active: true, validFor: null }],
        }),
      ],
    }),
  );
  expect(JSON.parse(source)).toEqual({
    name: "Account",
    label: "The Account",
    labelPlural: "The Accounts",
    keyPrefix: "001",
    childRelationships: [{ relationshipName: "Contacts", childSObject: "Contact", field: "AccountId" }],
    recordTypes: [{ name: "Main", developerName: "Main", active: true }],
    fields: [
      {
        name: "OwnerId",
        label: "The OwnerId",
        type: "reference",
        inlineHelpText: "Who",
        relationshipName: "Owner",
        referenceTo: ["User"],
      },
      { name: "Total__c", label: "The Total__c", type: "double", calculatedFormula: "a + b" },
      {
        name: "Rating",
        label: "The Rating",
        type: "picklist",
        picklistValues: [{ value: "Hot", label: "Hot!", active: true }],
      },
    ],
  });
});

test.each<[string, Record<string, unknown>]>([
  ["no fields", { fields: undefined }],
  ["fields that are no list", { fields: {} }],
  ["a field that is no object", { fields: [null] }],
  ["a field without a type", { fields: [{ name: "a" }] }],
  ["a field whose name could not stand in a query", { fields: [field("a FROM b", "string")] }],
  ["more than 5,000 fields", { fields: Array.from({ length: 5_001 }, (_, at) => field(`f${at}`, "int")) }],
  ["child relationships that are no list", { childRelationships: 7 }],
])("a description with %s is none of Salesforce's", (_what, more) => {
  expect(() => descriptionOf(describing("A", more))).toThrow("did not answer as the Salesforce API does");
});
