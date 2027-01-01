/** The reads Studio writes for an object, each one the editor takes, whatever signs its name has. */
import { describe, expect, test } from "bun:test";
import manifest from "../../libredb-provider.json" with { type: "json" };
import { AZURE_FUNCTIONS } from "../../src/functions";
import { readRequest } from "../../src/request";

const { azureTable, azureSelect, azureRowAction } = AZURE_FUNCTIONS.azurestorage;

test("a click on a table and Generate Query", () => {
  expect(azureTable(["orders"])).toBe('{"entities": {"table": "orders"}}');
  expect(azureSelect(["orders"])).toBe(
    `{"entities": {"table": "orders", "filter": "PartitionKey eq 'value'", "limit": 500}}`,
  );
});

test("each action the manifest names, and no other", () => {
  const write = (kind: string, name: string) =>
    manifest.engines[0]!.objects.rowActions.filter(({ kinds }) => kinds.includes(kind)).map(({ id }) =>
      azureRowAction([name], id),
    );
  expect(write("queue", "jobs")).toEqual(['{"messages": {"queue": "jobs", "limit": 32}}']);
  expect(write("container", "reports")).toEqual(['{"blobs": {"container": "reports", "limit": 1000}}']);
  expect(write("blob", "reports/a/1.csv")).toEqual([
    '{"blobs": {"container": "reports", "prefix": "a/1.csv", "include": ["snapshots", "versions", "deleted"]}}',
  ]);
  expect(azureRowAction(["jobs"], "another")).toBeNull();
  expect(azureRowAction(["reports"], "versions")).toBeNull();
});

describe("a blob's name", () => {
  test.each(['a "b" \\ c', "it's", "line\nend", "ü 日本", "bidi \u202e end", "$&`"])(
    "%j comes back as it is",
    (name) => {
      const text = azureRowAction([`reports/${name}`], "versions")!;
      expect(readRequest(text)).toMatchObject({ container: "reports", prefix: name });
      expect(text).not.toMatch(/[\p{Cc}\p{Cf}]/u);
    },
  );
});
