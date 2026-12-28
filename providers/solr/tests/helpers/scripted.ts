/** A `Send` that answers what a test hands it for a route, and records what it was asked. */
import { isObject, type JsonObject, parseExact } from "../../src/answer";
import type { Answer, Send } from "../../src/client";
import { refusalOf } from "../../src/refusals";
import type { SolrRequest } from "../../src/routes";
import { errorAnswer } from "./fake-server";

type Reply = object | Error | ((request: SolrRequest) => object | Error | Promise<object>);

/** The failure the client throws for a refusal of the server. */
export function refused(status: number, request: SolrRequest, message?: string) {
  const body = message === undefined ? undefined : errorAnswer(status, message).body;
  return refusalOf(status, body, { request, basePath: "/solr", secretForms: [] });
}

/** `body` as the client answers it: an answer of JSON text, whose long numbers keep their digits. */
export function answered(body: object): Answer {
  const text = JSON.stringify({ responseHeader: { status: 0 }, ...body });
  const parsed = parseExact(text) as JsonObject;
  const { partialResults = false } = isObject(parsed.responseHeader) ? parsed.responseHeader : {};
  return { body: parsed, bytes: Buffer.byteLength(text), partial: partialResults !== false };
}

export function scripted(replies: Readonly<Record<string, Reply>>): { send: Send; requests: SolrRequest[] } {
  const requests: SolrRequest[] = [];
  return {
    requests,
    async send(request) {
      requests.push(request);
      const reply = replies[request.route] ?? refused(404, request);
      const body = await (typeof reply === "function" ? reply(request) : reply);
      if (body instanceof Error) throw body;
      return answered(body);
    },
  };
}
