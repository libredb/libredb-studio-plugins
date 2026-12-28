/** The bound over all the answers of one call: that it adds them up, and that a large server fits. */
import { expect, test } from "bun:test";
import { withinTotal } from "../../src/answer-total";
import type { Send } from "../../src/client";
import { describeAll } from "../../src/objects";
import { scripted } from "../helpers/scripted";

const MIB = 1_048_576;

test("the answers of one call hold 64 MiB together, and the one that passes it ends the call", async () => {
  let asked = 0;
  const send: Send = async () => {
    asked += 1;
    return { body: {}, bytes: 32 * MIB, partial: false };
  };
  const bounded = withinTotal(send);
  await bounded({ route: "system" });
  await bounded({ route: "system" });
  await expect(bounded({ route: "system" })).rejects.toMatchObject({
    kind: "byte-budget-refusal",
    message: "The answers to this call are larger than 64 MiB together, the most one call may take.",
  });
  expect(asked).toBe(3);
  // Another call counts from nothing.
  await withinTotal(send)({ route: "system" });
});

test("200 collections of 500 fields each fit", async () => {
  const collections = Array.from({ length: 200 }, (_, at) => `collection-${at}`);
  // A field as `showDefaults` answers one, with every member it has.
  const flags = Object.fromEntries(
    "indexed stored docValues termVectors termPositions termOffsets termPayloads omitNorms omitTermFreqAndPositions omitPositions storeOffsetsWithPositions multiValued large uninvertible sortMissingLast required tokenized useDocValuesAsStored"
      .split(" ")
      .map((flag) => [flag, false]),
  );
  const fields = Array.from({ length: 500 }, (_, at) => ({
    name: `a_field_of_the_schema_${at}`,
    type: "string",
    ...flags,
  }));
  // The same fields as the index states them.
  const held = { type: "string", schema: "I-SD---Ooooooooo-l", docs: 1_000_000 };
  const indexed = Object.fromEntries(fields.map(({ name }) => [name, held]));
  let bytes = 0;
  const { send } = scripted({
    collections: { collections },
    uniqueKey: { uniqueKey: "id" },
    fields: { fields },
    indexFields: { fields: indexed },
  });
  const counted: Send = async (request) => {
    const answer = await send(request);
    bytes += answer.bytes;
    return answer;
  };
  expect((await describeAll(withinTotal(counted), "solrcloud", "collection")).details).toHaveLength(200);
  // More than the bound of one answer, so that number would refuse such a server.
  expect(bytes / MIB).toBeGreaterThan(32);
});
