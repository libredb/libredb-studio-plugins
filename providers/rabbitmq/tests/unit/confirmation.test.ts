/**
 * rabbitread's confirmation reader: Studio asks before a peek, and before nothing else, by the parser the console runs.
 * Each answer is held to the SDK's own answer check at the confirmation slot, as Studio's host holds it.
 */
import { describe, expect, test } from "bun:test";
import { checkFunctionAnswer } from "@libredb/provider-sdk/calls";
import { rabbitmqConfirmation } from "../../src/confirmation";
import { parseEditorRequest } from "../../src/request";

function operations(text: string): readonly string[] {
  const answer = rabbitmqConfirmation(text);
  const held = checkFunctionAnswer("/statementLanguageData/confirmation/function", answer, [text]);
  if (held.kind !== "read") throw new Error(`${text}: the SDK refuses the answer: ${held.refusal}`);
  if (answer.kind !== "operations") throw new Error(`${text}: ${answer.kind}`);
  return answer.operations;
}

describe("what Studio asks before", () => {
  test.each([
    ['{"vhost": "/", "queue": "orders", "peek": true}'],
    ['  {"peek":true,"limit":50,"queue":"orders","vhost":"/"}\n'],
    ['{"vhost": "/", "queue": "orders", "p\\u0065ek": true}'],
  ])("a peek, however it is written: %s", (text) => {
    expect(operations(text)).toEqual(["peek"]);
  });

  test.each([
    ['{"vhost": "/", "stream": "events", "from": "last", "limit": 50}'],
    ['{"read": "queues"}'],
    ['{"read": "queues", "name": "peek"}'],
    ['{"vhost": "/", "stream": "peek"}'],
  ])("nothing for a read: %s", (text) => {
    expect(parseEditorRequest(text)).not.toHaveProperty("peek");
    expect(operations(text)).toEqual([]);
  });

  test.each([
    [""],
    ["peek"],
    ["null"],
    ['{"vhost": "/", "queue": "orders", "peek": "true"}'],
    ['{"vhost": "/", "queue": "orders", "peek": true, "limit": 51}'],
    ['{"vhost": "/", "queue": "orders", "peek": true, "peek": true}'],
    ['{"vhost": "/", "queue": "orders", "peek": true, "ackmode": "ack_requeue_false"}'],
  ])("nothing for a text the console refuses before it sends anything: %s", (text) => {
    expect(() => parseEditorRequest(text)).toThrow();
    expect(operations(text)).toEqual([]);
  });
});
