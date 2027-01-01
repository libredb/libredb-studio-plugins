/** A `Send` that answers what a test hands it for a route, and records what it was asked. */
import type { Fields, JsonObject } from "../../src/answer";
import type { Answer, Send } from "../../src/client";
import { refusalOf } from "../../src/refusals";
import type { ApiRequest, RouteName } from "../../src/routes";

/** The failure the client throws for a refusal of the server. */
export const refused = (status: number, route: RouteName, text = "") =>
  refusalOf({ status, contentType: "text/plain", text }, { request: { route }, basePath: "", secretForms: [] });

const copied = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

/** `data` as the client answers it. */
export const answered = (data: object, partial?: boolean): Answer => ({
  lines: [],
  data: copied(data) as JsonObject,
  bytes: Buffer.byteLength(JSON.stringify(data)),
  partial,
});

/** Lines or rows as the client answers them. */
export const answeredLines = (lines: readonly Readonly<Record<string, string>>[], partial?: boolean): Answer => ({
  lines: lines.map((line): Fields => new Map(Object.entries(line))),
  bytes: lines.reduce((sum, line) => sum + Buffer.byteLength(JSON.stringify(line)) + 1, 0),
  partial,
});

/** A list as the server answers one: each name with the number of lines that have it, 1 where a test states none. */
export const listed = (...values: readonly (string | readonly [value: string, hits: number])[]) => ({
  values: values.map((each) => (typeof each === "string" ? [each, 1] : each)).map(([value, hits]) => ({ value, hits })),
});

/** Each reply is what an answer holds, a list of lines for a query, or an error to throw, or a function for one. */
export function scripted(replies: Readonly<Partial<Record<RouteName, unknown>>>): {
  send: Send;
  requests: ApiRequest[];
} {
  const requests: ApiRequest[] = [];
  return {
    requests,
    async send(request) {
      requests.push(request);
      const { route } = request;
      const reply = Object.hasOwn(replies, route) ? replies[route] : refused(404, route);
      const data: unknown = typeof reply === "function" ? await reply(request) : reply;
      if (data instanceof Error) throw data;
      return route === "query" ? answeredLines(data as never) : answered(data as object);
    },
  };
}
