/** A `Send` that answers what a test hands it for an operation, and records what it was asked. */
import type { DynamoRequest, JsonObject, Send } from "../../src/client";
import { refusalOf } from "../../src/refusals";
import { errorAnswer } from "./fake-server";

type Reply = JsonObject | Error | ((body: JsonObject) => JsonObject | Error | Promise<JsonObject>);

export function scripted(replies: Readonly<Record<string, Reply>>): { send: Send; requests: DynamoRequest[] } {
  const requests: DynamoRequest[] = [];
  return {
    requests,
    async send(request) {
      requests.push(request);
      const reply = replies[request.operation] ?? refused("UnknownOperationException", request.operation);
      const body = await (typeof reply === "function" ? reply(request.body) : reply);
      if (body instanceof Error) throw body;
      return { body, bytes: JSON.stringify(body).length };
    },
  };
}

/** The failure the client throws for a refusal of the server. */
export function refused(code: string, operation: DynamoRequest["operation"] = "Scan", message = "the server's text") {
  const context = { operation, continues: false, writes: false, secretForms: [] };
  return refusalOf(400, errorAnswer(code, message).body, context);
}
