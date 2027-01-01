/** One message of ActiveMQ Classic as the browse of its queue answers it. */
import type { JsonObject } from "../answer";
import { type Body, byteBody } from "../body";
import { notBridge } from "../errors";
import { propertiesOf } from "../properties";
import { bodyCells, type Cells, columns, messageColumns } from "../rows";
import { cellOf, countOf, textOf, timeOf } from "../values";

export const CLASSIC_COLUMNS = messageColumns(columns.string("original_destination"));

export interface ClassicMessage {
  readonly cells: Cells;
  /** Whether its bytes are shown in part. */
  readonly cut: boolean;
}

/** The type and the body by the member the broker writes: it writes none for an object, a stream and a plain message. */
function bodyOf(message: JsonObject): Body & { readonly type?: string } {
  const text = textOf(message.Text);
  if (text !== undefined) return { type: "text", text, form: "text" };
  const map = textOf(message.ContentMap);
  if (map !== undefined) return { type: "map", text: map, form: "map" };
  if (Array.isArray(message.BodyPreview)) {
    return { type: "bytes", ...byteBody(message.BodyPreview, cellOf(message.BodyLength)) };
  }
  return { form: "not shown by the broker" };
}

export function readClassicMessage(message: JsonObject, position: number): ClassicMessage {
  const { JMSMessageID: id, BodyPreview: preview } = message;
  if (typeof id !== "string") throw notBridge();
  const { type, ...body } = bodyOf(message);
  const mode = textOf(message.JMSDeliveryMode);
  return {
    cells: {
      position,
      id,
      time: timeOf(message.JMSTimestamp),
      type,
      ...bodyCells(body),
      properties: propertiesOf(message),
      priority: cellOf(message.JMSPriority),
      persistent: mode === undefined ? undefined : mode === "PERSISTENT",
      redelivered: cellOf(message.JMSRedelivered),
      expires: timeOf(message.JMSExpiration),
      correlation_id: textOf(message.JMSCorrelationID),
      reply_to: textOf(message.JMSReplyTo),
      jms_type: textOf(message.JMSType),
      group_id: textOf(message.JMSXGroupID),
      user_id: textOf(message.JMSXUserID),
      original_destination: textOf(message.OriginalDestination),
    },
    cut: Array.isArray(preview) && preview.length < countOf(message.BodyLength),
  };
}
