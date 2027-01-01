/** One message of Artemis as the browse of its queue answers it. */
import type { JsonObject } from "../answer";
import { type Body, byteBody, encodedBody } from "../body";
import { notBridge } from "../errors";
import { propertiesOf } from "../properties";
import { bodyCells, type Cells, columns, messageColumns } from "../rows";
import { cellOf, memberOf, textOf, timeOf } from "../values";

export const ARTEMIS_COLUMNS = messageColumns([...columns.number("size"), ...columns.string("protocol")]);

/** The types of a message by the number the broker writes. */
const TYPES: Readonly<Record<string, string>> = {
  0: "message",
  2: "object",
  3: "text",
  4: "bytes",
  5: "map",
  6: "stream",
};
const BYTES = 4;
/** Map, object and stream: what came is the broker's own encoding of them. */
const ENCODED: ReadonlySet<unknown> = new Set([2, 5, 6]);

/** The properties the broker keeps the message's own headers in. */
const HEADERS = {
  correlation_id: "JMSCorrelationID",
  reply_to: "JMSReplyTo",
  jms_type: "JMSType",
  group_id: "_AMQ_GROUP_ID",
} as const;
const LARGE_SIZE = "_AMQ_LARGE_SIZE";
const OWN_COLUMN: ReadonlySet<string> = new Set([...Object.values(HEADERS), LARGE_SIZE]);

/** What the broker writes behind a text it cut. */
const CUT = /, \+ [0-9]+ more$/;

/** The bytes Artemis shows of a body unless configured otherwise. It does not tell where there are more. */
const MOST_BYTES = 256;

export interface ArtemisMessage {
  readonly cells: Cells;
  /** Whether its text ends as one the broker cut, and whether it is too large for the broker to show. */
  readonly cut: boolean;
  readonly large: boolean;
  /** Whether its bytes are as many as the broker shows, so that there may be more. */
  readonly full: boolean;
}

function bodyOf(message: JsonObject, large: boolean): Body | undefined {
  if (large) {
    return { form: "large, not shown by the broker", bytes: cellOf(memberOf(message.LongProperties, LARGE_SIZE)) };
  }
  const text = textOf(message.text);
  if (text !== undefined) return { text, form: "text" };
  const { BodyPreview: preview, type } = message;
  if (type === BYTES) return byteBody(preview);
  // A message without a body has an empty preview.
  if (!Array.isArray(preview) || preview.length === 0) return undefined;
  return ENCODED.has(type) ? encodedBody(preview) : byteBody(preview);
}

export function readArtemisMessage(message: JsonObject, position: number): ArtemisMessage {
  const { messageID: id, type } = message;
  if (typeof id !== "string" && typeof id !== "number") throw notBridge();
  const large = message.largeMessage === true;
  const body = bodyOf(message, large);
  const headers = Object.entries(HEADERS).map(([name, property]) => [
    name,
    textOf(memberOf(message.StringProperties, property)),
  ]);
  return {
    cells: {
      position,
      id: String(id),
      time: timeOf(message.timestamp),
      type: TYPES[String(type)] ?? cellOf(type),
      ...(body === undefined ? {} : bodyCells(body)),
      properties: propertiesOf(message, OWN_COLUMN),
      priority: cellOf(message.priority),
      persistent: cellOf(message.durable),
      redelivered: cellOf(message.redelivered),
      expires: timeOf(message.expiration),
      ...Object.fromEntries(headers),
      user_id: textOf(message.userID),
      size: cellOf(message.persistentSize),
      protocol: textOf(message.protocol),
    },
    cut: !large && CUT.test(textOf(message.text) ?? ""),
    large,
    full: !large && Array.isArray(message.BodyPreview) && message.BodyPreview.length >= MOST_BYTES,
  };
}
