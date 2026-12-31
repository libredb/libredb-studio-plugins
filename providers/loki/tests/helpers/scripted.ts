/** A `Send` that answers what a test hands it for a route, and records what it was asked. */
import type { Answer, Send } from "../../src/client";
import { refusalOf } from "../../src/refusals";
import type { ApiRequest, RouteName } from "../../src/routes";

type Reply = unknown;

/** The failure the client throws for a refusal of the server. */
export const refused = (status: number, route: RouteName, text = "") =>
  refusalOf({ status, contentType: "text/plain", text }, { route, basePath: "", secretForms: [] });

/** `data` as the client answers it. */
export const answered = (data: unknown, warnings: readonly string[] = []): Answer => ({
  data: data === undefined ? undefined : JSON.parse(JSON.stringify(data)),
  bytes: Buffer.byteLength(JSON.stringify(data) ?? ""),
  warnings,
});

/** Each reply is what `data` holds, an error to throw, or a function that answers one of the two for a request. */
export function scripted(replies: Readonly<Partial<Record<RouteName, Reply>>>): { send: Send; requests: ApiRequest[] } {
  const requests: ApiRequest[] = [];
  return {
    requests,
    async send(request) {
      requests.push(request);
      const { route } = request;
      const reply = Object.hasOwn(replies, route) ? replies[route] : refused(404, route);
      const data: unknown = typeof reply === "function" ? await reply(request) : reply;
      if (data instanceof Error) throw data;
      return answered(data);
    },
  };
}
