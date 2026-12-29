/** A `Send` that answers what a test hands it for an operation, and records what it was asked. */
import type { DatabricksRequest, JsonObject, Send } from "../../src/client";
import { refusalOf } from "../../src/refusals";

type Reply = JsonObject | Error | ((request: DatabricksRequest) => JsonObject | Error | Promise<JsonObject>);

export function scripted(replies: Readonly<Record<string, Reply>>): { send: Send; requests: DatabricksRequest[] } {
  const requests: DatabricksRequest[] = [];
  return {
    requests,
    async send(request) {
      requests.push(request);
      const reply = replies[request.operation] ?? refused(404, request.operation);
      const body = await (typeof reply === "function" ? reply(request) : reply);
      if (body instanceof Error) throw body;
      return { body, bytes: JSON.stringify(body).length };
    },
  };
}

/** The failure the client throws for a refusal of the server. */
export function refused(status: number, operation: DatabricksRequest["operation"], message = "the server's text") {
  return refusalOf(status, { error_code: "A_CODE", message }, { operation, secretForms: [] });
}
