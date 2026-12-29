/** The bound over all the answers of one call: that it adds them up, and that the longest list fits. */
import { expect, test } from "bun:test";
import { withinTotal } from "../../src/answer-total";
import type { JsonObject, Send } from "../../src/client";
import { describeAll, listObjects } from "../../src/objects";
import { scripted } from "../helpers/scripted";

const MIB = 1_048_576;

test("the answers of one call hold 64 MiB together, and the one that passes it ends the call", async () => {
  let asked = 0;
  const send: Send = async () => {
    asked += 1;
    return { body: {}, bytes: 16 * MIB };
  };
  const bounded = withinTotal(send);
  const request = { operation: "ListDatabases", body: {} } as const;
  for (let each = 0; each < 4; each += 1) {
    // oxlint-disable-next-line no-await-in-loop -- one answer after the other, so the fifth is the one refused.
    expect(await bounded(request)).toEqual({ body: {}, bytes: 16 * MIB });
  }
  await expect(bounded(request)).rejects.toMatchObject({
    kind: "byte-budget-refusal",
    message: "The answers to this call are larger than 64 MiB together, the most one call may take.",
  });
  expect(asked).toBe(5);
  // Another call counts from nothing.
  expect(await withinTotal(send)(request)).toEqual({ body: {}, bytes: 16 * MIB });
});

test("10,000 tables of 100 columns are listed, and described as far as one call holds them", async () => {
  const Columns = Array.from({ length: 100 }, (_, at) => ({
    Name: `a_column_of_the_table_${at}`,
    Type: "decimal(38,9)",
    Comment: "what the column holds, in a sentence",
  }));
  const table = (at: number, whole: boolean): JsonObject => ({
    Name: `t_${String(at).padStart(5, "0")}`,
    TableType: "EXTERNAL_TABLE",
    ...(whole ? { Columns, Parameters: { location: "s3://a-bucket/a/folder/" } } : {}),
  });
  const { send } = scripted({
    ListDataCatalogs: { DataCatalogsSummary: [{ CatalogName: "AwsDataCatalog", Type: "GLUE" }] },
    ListTableMetadata: ({ NextToken, AttributesToGet }) => {
      const from = Number(NextToken ?? 0);
      const tables = Array.from({ length: 50 }, (_, at) => table(from + at, AttributesToGet === undefined));
      return { TableMetadataList: tables, ...(from + 50 < 10_000 ? { NextToken: String(from + 50) } : {}) };
    },
  });
  const scope = () => ({ send: withinTotal(send), workgroup: "wg", database: undefined, catalogTypes: new Map() });
  expect(await listObjects(scope(), ["AwsDataCatalog", "d"], "table")).toHaveLength(10_000);
  const { details, truncated } = await describeAll(scope(), ["AwsDataCatalog", "d"], "table");
  expect(details.length).toBeGreaterThan(2_000);
  expect(details.length).toBeLessThan(10_000);
  expect(truncated).toEqual({
    limit: details.length,
    reason: `The first ${details.length.toLocaleString("en-US")} that Athena listed are described.`,
  });
});
