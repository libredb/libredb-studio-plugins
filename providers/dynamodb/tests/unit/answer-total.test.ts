/** The bound over all the answers of one call: that it adds them up, and that an account of the largest kind fits. */
import { expect, test } from "bun:test";
import { withinTotal } from "../../src/answer-total";
import type { Send } from "../../src/client";
import { describeAll } from "../../src/objects";
import { scripted } from "../helpers/scripted";

const MIB = 1_048_576;

test("the answers of one call hold 32 MiB together, and the one that passes it ends the call", async () => {
  let asked = 0;
  const send: Send = async () => {
    asked += 1;
    return { body: {}, bytes: 8 * MIB };
  };
  const bounded = withinTotal(send);
  const request = { operation: "ListTables", body: {} } as const;
  for (let each = 0; each < 4; each += 1) {
    // oxlint-disable-next-line no-await-in-loop -- one answer after the other, so the fifth is the one refused.
    expect(await bounded(request)).toEqual({ body: {}, bytes: 8 * MIB });
  }
  await expect(bounded(request)).rejects.toMatchObject({
    kind: "byte-budget-refusal",
    message: "The answers to this call are larger than 32 MiB together, the most one call may take.",
  });
  expect(asked).toBe(5);
  // Another call counts from nothing.
  expect(await withinTotal(send)(request)).toEqual({ body: {}, bytes: 8 * MIB });
});

test("10,000 names and 1,000 descriptions of tables with 20 global indexes each fit", async () => {
  const names = Array.from({ length: 10_000 }, (_, at) => `${"n".repeat(60)}-${String(at).padStart(5, "0")}`);
  const describe = (name: string) => {
    const arn = `arn:aws:dynamodb:eu-west-1:123456789012:table/${name}`;
    const keys = [
      { AttributeName: "partitionKeyAttribute", KeyType: "HASH" },
      { AttributeName: "sortKeyAttribute", KeyType: "RANGE" },
    ];
    const throughput = {
      LastIncreaseDateTime: 1_700_000_000.123,
      LastDecreaseDateTime: 1_700_000_000.123,
      NumberOfDecreasesToday: 0,
      ReadCapacityUnits: 40_000,
      WriteCapacityUnits: 40_000,
    };
    const figures = { ProvisionedThroughput: throughput, ItemCount: 1_000_000_000, IndexSizeBytes: 1_000_000_000_000 };
    return {
      Table: {
        TableName: name,
        TableArn: arn,
        TableId: "00000000-0000-0000-0000-000000000000",
        TableStatus: "ACTIVE",
        KeySchema: keys,
        AttributeDefinitions: Array.from({ length: 42 }, (_, at) => ({
          AttributeName: `anAttributeOfAnIndex${at}`,
          AttributeType: "S",
        })),
        ...figures,
        GlobalSecondaryIndexes: Array.from({ length: 20 }, (_, at) => ({
          IndexName: `anIndexOfTheTable${at}`,
          IndexArn: `${arn}/index/anIndexOfTheTable${at}`,
          IndexStatus: "ACTIVE",
          KeySchema: keys,
          Projection: { ProjectionType: "INCLUDE", NonKeyAttributes: ["one", "two", "three", "four", "five"] },
          ...figures,
        })),
      },
    };
  };
  let bytes = 0;
  const { send } = scripted({
    ListTables: ({ ExclusiveStartTableName: last }) => {
      const from = last === undefined ? 0 : names.indexOf(String(last)) + 1;
      const page = names.slice(from, from + 100);
      return { TableNames: page, ...(from + 100 < names.length ? { LastEvaluatedTableName: page.at(-1) } : {}) };
    },
    DescribeTable: ({ TableName }) => describe(String(TableName)),
  });
  const counted: Send = async (request) => {
    const answer = await send(request);
    bytes += answer.bytes;
    return answer;
  };
  const { details, truncated } = await describeAll(withinTotal(counted));
  expect([details.length, truncated?.limit]).toEqual([1_000, 1_000]);
  // More than the bound of one answer, so that number would refuse such an account.
  expect(bytes / MIB).toBeGreaterThan(16);
});
