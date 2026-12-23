/**
 * rabbitread's confirmation reader: Studio asks before a peek, and before nothing else, by the parser the console runs.
 * Each answer is held to the SDK's own answer check at the confirmation slot, as Studio's host holds it.
 */
import { describe, expect, test } from "bun:test";
import { checkFunctionAnswer } from "@libredb/provider-sdk/calls";
import { rabbitmqConfirmation } from "../../src/confirmation";
import { parseEditorRequest } from "../../src/request";

function reading(text: string) {
  const answer = rabbitmqConfirmation(text);
  const held = checkFunctionAnswer("/statementLanguageData/confirmation/function", answer, [text]);
  if (held.kind !== "read") throw new Error(`${text}: the SDK refuses the answer: ${held.refusal}`);
  return answer;
}

/** What the parser of the console says of a text it refuses. */
function refusal(text: string): string {
  try {
    parseEditorRequest(text);
  } catch (error) {
    return (error as Error).message;
  }
  throw new Error(`${text}: not refused`);
}

const PEEK = '{"vhost": "/", "queue": "orders", "peek": true}';

describe("what Studio asks before", () => {
  test.each([
    ['{"vhost": "/", "queue": "orders", "peek": true}'],
    ['  {"peek":true,"limit":32,"queue":"orders","vhost":"/"}\n'],
    ['{"vhost": "/", "queue": "orders", "p\\u0065ek": true}'],
  ])("a peek, however it is written: %s", (text) => {
    expect(reading(text)).toEqual({ kind: "operations", operations: ["peek"] });
  });

  test.each([
    ['{"vhost": "/", "stream": "events", "from": "last", "limit": 50}'],
    ['{"read": "queues"}'],
    ['{"read": "queues", "name": "peek"}'],
    ['{"vhost": "/", "stream": "peek"}'],
  ])("nothing for a read: %s", (text) => {
    expect(parseEditorRequest(text)).not.toHaveProperty("peek");
    expect(reading(text)).toEqual({ kind: "operations", operations: [] });
  });

  test.each([
    [""],
    ["peek"],
    ["null"],
    ['{"vhost": "/", "queue": "orders", "peek": "true"}'],
    ['{"vhost": "/", "queue": "orders", "peek": true, "limit": 33}'],
    ['{"vhost": "/", "queue": "orders", "peek": true, "peek": true}'],
    ['{"vhost": "/", "queue": "orders", "peek": true, "ackmode": "ack_requeue_false"}'],
    // Each half is a peek: Studio's route for scripts splits a text at ";" once this answer lets it through.
    [`${PEEK}; ${PEEK}`],
    [`${PEEK};`],
    // A name Studio's check would refuse unescaped: a format character, one of them past the first plane.
    ['{"vhost": "/", "stream": "events", "\u200b\u{e0041}": 1}'],
  ])("no confirmation for a text the console refuses, but the parser's own refusal: %s", (text) => {
    expect(reading(text)).toEqual({ kind: "refusal", sentence: refusal(text) });
  });
});
