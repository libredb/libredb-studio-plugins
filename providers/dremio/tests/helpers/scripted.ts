/**
 * A `Send` that answers what a test hands it for an operation, and records what it was asked. It builds the address of
 * each request, as the client does, so a name no address can hold is refused here too.
 */
import type { JsonObject } from "../../src/answer";
import type { DremioRequest, Send } from "../../src/client";
import { pathOf } from "../../src/operations";
import { refusalOf } from "../../src/refusals";

type Reply = JsonObject | Error | ((request: DremioRequest) => JsonObject | Error | Promise<JsonObject>);

export function scripted(replies: Readonly<Record<string, Reply>>): { send: Send; requests: DremioRequest[] } {
  const requests: DremioRequest[] = [];
  return {
    requests,
    async send(request) {
      pathOf(request.operation, request.parts ?? []);
      requests.push(request);
      const reply = replies[request.operation] ?? refused(404, request.operation);
      const body = await (typeof reply === "function" ? reply(request) : reply);
      if (body instanceof Error) throw body;
      return { body, text: "", bytes: JSON.stringify(body).length };
    },
  };
}

/** The failure the client throws for a refusal of the server. */
export function refused(status: number, operation: DremioRequest["operation"], errorMessage = "the server's text") {
  return refusalOf(status, { errorMessage, moreInfo: "" }, { operation, typedToken: true, secretForms: [] });
}
