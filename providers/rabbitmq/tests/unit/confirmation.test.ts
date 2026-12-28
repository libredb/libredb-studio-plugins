/**
 * rabbitread's confirmation reader: Studio asks before a peek, and before nothing else, by the parser the console runs.
 * Told the connection, it refuses a peek the connection does not allow, in the words of the run.
 * Each answer is held to the SDK's own answer check at the confirmation slot, as Studio's host holds it.
 */
import { describe, expect, test } from "bun:test";
import {
  type ConfirmationConnection,
  type ConnectionFieldValues,
  type ProviderImpl,
  checkFunctionAnswer,
  confirmationConnection,
} from "@libredb/provider-sdk/calls";
import manifest from "../../libredb-provider.json" with { type: "json" };
import { rabbitmqConfirmation } from "../../src/confirmation";
import { PEEK_OFF, PEEK_READ_ONLY } from "../../src/errors";
import { rabbitmqProviderImpl } from "../../src/provider";
import { parseEditorRequest } from "../../src/request";
import { createManagementStub, jsonOk } from "../helpers/management-stub";
import { EDITOR, callContext, openContext, refusalOf, rejection, served } from "../helpers/served";

function reading(text: string, connection?: ConfirmationConnection) {
  const answer = connection === undefined ? rabbitmqConfirmation(text) : rabbitmqConfirmation(text, connection);
  const asked = connection === undefined ? [text] : [text, connection];
  const held = checkFunctionAnswer("/statementLanguageData/confirmation/function", answer, asked);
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

/** Reads, which change nothing. */
const READS = [
  ['{"vhost": "/", "stream": "events", "from": "last", "limit": 50}'],
  ['{"read": "queues"}'],
  ['{"read": "queues", "name": "peek"}'],
  ['{"vhost": "/", "stream": "peek"}'],
];

/** Texts the console's parser refuses. */
const REFUSED = [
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
];

describe("what Studio asks before", () => {
  test.each([
    ['{"vhost": "/", "queue": "orders", "peek": true}'],
    ['  {"peek":true,"limit":32,"queue":"orders","vhost":"/"}\n'],
    ['{"vhost": "/", "queue": "orders", "p\\u0065ek": true}'],
  ])("a peek, however it is written: %s", (text) => {
    expect(reading(text)).toEqual({ kind: "operations", operations: ["peek"] });
  });

  test.each(READS)("nothing for a read: %s", (text) => {
    expect(parseEditorRequest(text)).not.toHaveProperty("peek");
    expect(reading(text)).toEqual({ kind: "operations", operations: [] });
  });

  test.each(REFUSED)("no confirmation for a text the console refuses, but the parser's own refusal: %s", (text) => {
    expect(reading(text)).toEqual({ kind: "refusal", sentence: refusal(text) });
  });
});

describe("told the connection", () => {
  /** The connection as Studio tells it, with the class its grant gives Broker operations. */
  const told = (
    values: ConnectionFieldValues,
    { readOnly = false, granted = "identity" }: { readOnly?: boolean; granted?: "identity" | "secret" } = {},
  ): ConfirmationConnection =>
    confirmationConnection({
      readOnly,
      fieldClasses: manifest.engines[0].connection.declaredFields.map(({ name }) => ({
        field: name,
        class: name === "brokerOperations" ? granted : "identity",
      })),
      hostPathFields: [],
      values,
    });
  const ASKED = { kind: "operations", operations: ["peek"] } as const;

  /** Connections that open and do not allow a peek, with what the peek is refused for. */
  const REFUSING: readonly (readonly [string, ConnectionFieldValues, boolean, string])[] = [
    ["no Broker operations", {}, false, PEEK_OFF],
    ["an empty one", { brokerOperations: "" }, false, PEEK_OFF],
    ["off", { brokerOperations: "off" }, false, PEEK_OFF],
    ["peek, read-only", { brokerOperations: "peek" }, true, PEEK_READ_ONLY],
    ["off, read-only", { brokerOperations: "off" }, true, PEEK_OFF],
  ];

  test.each(REFUSING)("a peek is refused in place of asking: %s", (_name, values, readOnly, sentence) => {
    expect(reading(PEEK, told(values, { readOnly }))).toEqual({ kind: "refusal", sentence });
  });

  test.each(REFUSING)("the sentence is the one the run refuses with: %s", async (_name, values, readOnly) => {
    const stub = createManagementStub({
      "GET /api/whoami": jsonOk({ name: "reader", tags: ["management"] }),
      "GET /api/overview?columns=rabbitmq_version,product_name": jsonOk({
        rabbitmq_version: "4.4.1",
        product_name: "RabbitMQ",
      }),
    });
    const record = served(rabbitmqProviderImpl({ managementTransport: stub.factory }) as ProviderImpl<unknown>);
    const { handle } = await record.open(
      openContext({ connection: values, policy: { ...EDITOR, refuseWrites: readOnly } }),
    );
    const error = await rejection(
      record.console.execute(handle, { statement: PEEK, page: { unlimited: true } }, callContext()),
    );
    expect(reading(PEEK, told(values, { readOnly }))).toEqual({
      kind: "refusal",
      sentence: refusalOf(error).message,
    });
    await record.close(handle, callContext());
  });

  test("a word the open refuses allows no peek", () => {
    expect(reading(PEEK, told({ brokerOperations: "PEEK" }))).toEqual({ kind: "refusal", sentence: PEEK_OFF });
  });

  test("a connection that allows a peek is asked about it, as where no connection is told", () => {
    expect(reading(PEEK, told({ brokerOperations: "peek" }))).toEqual(ASKED);
    expect(reading(PEEK)).toEqual(ASKED);
  });

  test("a field Studio withholds is not read as one that is off, and the read-only mode is still told", () => {
    const values = { brokerOperations: "off" };
    expect(reading(PEEK, told(values, { granted: "secret" }))).toEqual(ASKED);
    expect(reading(PEEK, told(values, { granted: "secret", readOnly: true }))).toEqual({
      kind: "refusal",
      sentence: PEEK_READ_ONLY,
    });
  });

  test.each([...READS, ...REFUSED])("a read and a text the console refuses are answered alike: %s", (text) => {
    for (const connection of [
      ...REFUSING.map(([, values, readOnly]) => told(values, { readOnly })),
      told({ brokerOperations: "peek" }),
      told({}, { granted: "secret" }),
    ])
      expect(reading(text, connection)).toEqual(reading(text));
  });
});
