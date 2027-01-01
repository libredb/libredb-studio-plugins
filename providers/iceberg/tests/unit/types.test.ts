/** Types, partitioning and sort orders as text. */
import { describe, expect, test } from "bun:test";
import type { Field, FieldType, TableMetadata } from "../../src/answers";
import {
  currentPartitioning,
  currentSchemaOf,
  fieldsOf,
  partitioningText,
  pathOf,
  sortText,
  sourceNames,
  typeText,
} from "../../src/types";
import { CELL_CHARACTERS } from "../../src/values";

const column = (id: number, name: string, type: FieldType = "long"): Field => ({ id, name, type });

test("a type is written as Iceberg writes it", () => {
  const nested: FieldType = {
    type: "map",
    key: "string",
    value: { type: "list", element: { type: "struct", fields: [column(1, "a"), column(2, "b", "decimal(10, 2)")] } },
  };
  expect(typeText("timestamptz_ns")).toBe("timestamptz_ns");
  expect(typeText(nested)).toBe("map<string, list<struct<a: long, b: decimal(10, 2)>>>");
});

test("a type of thousands of fields ends where it is long enough", () => {
  const fields = Array.from({ length: 100_000 }, (_, at) => column(at, `column_${at}`));
  const text = typeText({ type: "struct", fields });
  expect(text).toHaveLength(16_384 + 3);
  expect(text).toEndWith("...");
});

test("a nested field has the names around it in front", () => {
  const inner: FieldType = { type: "list", element: { type: "struct", fields: [column(3, "c")] }, "element-id": 2 };
  const fields = fieldsOf({ fields: [column(1, "a", inner), column(4, "d")] });
  expect(fields.map((each) => [each.id, pathOf(each)])).toEqual([
    [1, "a"],
    [2, "a.element"],
    [3, "a.element.c"],
    [4, "d"],
  ]);
});

describe("the current schema", () => {
  const first = { "schema-id": 0, fields: [column(1, "old"), column(2, "gone")] };
  const second = { "schema-id": 1, fields: [column(1, "new")] };

  test("is the one the table names, or its only one", () => {
    expect(currentSchemaOf({ schemas: [first, second], "current-schema-id": 1 })).toBe(second);
    expect(currentSchemaOf({ schemas: [first] })).toBe(first);
    expect(currentSchemaOf({ schema: first })).toBe(first);
    expect(currentSchemaOf({ schemas: [first, second] })).toBeUndefined();
    expect(currentSchemaOf({})).toBeUndefined();
  });

  test("names a column by the newest schema that has it", () => {
    const nameOf = sourceNames({ schemas: [first, second], "current-schema-id": 1 });
    expect([1, 2, 3, undefined].map(nameOf)).toEqual(["new", "gone", "field 3", "field ?"]);
  });
});

const nameOf = (id: Field["id"]): string => `c${id as number}`;

test("a partitioning is written as Spark writes it", () => {
  const field = (transform: string, id = 1) => ({ transform, "source-id": id });
  const all = ["identity", "year", "month", "day", "hour", "bucket[16]", "truncate[4]", "void", "zorder"];
  expect(
    partitioningText(
      all.map((each) => field(each)),
      nameOf,
    ),
  ).toBe("c1, years(c1), months(c1), days(c1), hours(c1), bucket(16, c1), truncate(4, c1), zorder(c1)");
  expect(partitioningText([{ transform: "bucket[2]", "source-ids": [1, 2] }], nameOf)).toBe("bucket(2, c1, c2)");
  expect(partitioningText([], nameOf)).toBe("");
  expect(sortText({ fields: [{ ...field("day"), direction: "asc", "null-order": "nulls-first" }] }, nameOf)).toBe(
    "days(c1) asc nulls-first",
  );
});

test("a partitioning of thousands of fields on one long name ends where a cell does", () => {
  const fields = Array.from({ length: 10_000 }, () => ({ transform: "identity", "source-id": 1 }));
  const text = partitioningText(fields, () => "x".repeat(100_000));
  expect(text.length).toBeGreaterThan(CELL_CHARACTERS);
  expect(text.length).toBeLessThan(2 * CELL_CHARACTERS);
});

test("the current partitioning is the one the table names, its only one or that of format 1", () => {
  const [one, other] = [[{ transform: "day" }], [{ transform: "hour" }]];
  const specs = [
    { "spec-id": 0, fields: one },
    { "spec-id": 1, fields: other },
  ];
  const of = (metadata: TableMetadata) => currentPartitioning(metadata);
  expect(of({ "partition-specs": specs, "default-spec-id": 1 })).toBe(other);
  expect(of({ "partition-specs": specs.slice(0, 1) })).toBe(one);
  expect(of({ "partition-specs": specs })).toBeUndefined();
  expect(of({ "partition-spec": one })).toBe(one);
});
