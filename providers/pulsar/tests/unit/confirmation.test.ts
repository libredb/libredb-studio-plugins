/**
 * What Studio asks before a request runs: about one that opens a topic whatever its settings let go, and about no
 * other. Each answer is held to the SDK's own check of the slot, as Studio's host holds it.
 */
import { describe, expect, test } from "bun:test";
import { checkFunctionAnswer, type ConfirmationConnection, confirmationConnection } from "@libredb/provider-sdk/calls";
import { pulsarConfirmation } from "../../src/confirmation";
import { failureOf } from "../helpers/client";
import { session } from "../helpers/run";

function reading(text: string, connection?: ConfirmationConnection) {
  const asked = connection === undefined ? [text] : [text, connection];
  const answer = pulsarConfirmation(text, connection);
  const held = checkFunctionAnswer("/statementLanguageData/confirmation/function", answer, asked);
  if (held.kind !== "read") throw new Error(`${text}: the SDK refuses the answer: ${held.refusal}`);
  return answer;
}

const told = (readOnly: boolean): ConfirmationConnection =>
  confirmationConnection({ readOnly, fieldClasses: [], hostPathFields: [], values: {} });

const OPENS = '{"messages": {"topic": "acme/shop/orders", "mayOpen": true}}';
const ASKED = { kind: "operations", operations: ["mayOpen"] } as const;
const READS = [
  '{"messages": {"topic": "acme/shop/orders"}}',
  '{"messages": {"topic": "acme/shop/orders", "mayOpen": false}}',
  '{"messages": {"topic": "acme/shop/mayOpen", "from": "last"}}',
  '{"subscriptions": {"topic": "acme/shop/orders"}}',
];
const REFUSED = [
  "",
  "mayOpen",
  '{"messages": {"topic": "acme/shop/orders", "mayOpen": "true"}}',
  '{"messages": {"topic": "acme/shop/orders", "mayOpen": false, "mayOpen": true}}',
  // Studio's route for scripts runs the parts of a text by themselves.
  `${OPENS}; ${OPENS}`,
];

test.each([
  OPENS,
  ' {"subscriptions":{"mayOpen":true,"topic":"persistent://acme/shop/orders"}}\n',
  '{"messages": {"topic": "acme/shop/orders", "may\\u004fpen": true}}',
])("a topic that is to be opened in any case is asked about: %s", (text) => {
  expect(reading(text)).toEqual(ASKED);
  expect(reading(text, told(false))).toEqual(ASKED);
});

test.each(READS)("a read by the topic's settings is not: %s", (text) => {
  for (const connection of [undefined, told(false), told(true)]) {
    expect(reading(text, connection)).toEqual({ kind: "operations", operations: [] });
  }
});

describe("what the run refuses is refused in its words and not asked about", () => {
  test.each([...REFUSED.map((text) => [text, false] as const), [OPENS, true] as const])(
    "%s, read-only %p",
    async (text, readOnly) => {
      const { run, server } = await session();
      const { message } = await failureOf(run(text, { readOnly }));
      expect(reading(text, told(readOnly))).toEqual({ kind: "refusal", sentence: message });
      expect(server.requests).toEqual([]);
    },
  );
});
