/**
 * The captured answers of a real server (tests/fixtures), as the fake server hands them out. A list is captured whole
 * and cut to the page a request asks for, with the total in its header, as the real server pages it.
 */
import answers from "../fixtures/thethingsstack-3.37.0/answers.json" with { type: "json" };
import authInfo from "../fixtures/thethingsstack-3.37.0/auth-info.json" with { type: "json" };
import refusals from "../fixtures/thethingsstack-3.37.0/refusals.json" with { type: "json" };
import type { RouteId, RouteIds } from "../../src/routes";
import type { Answer, Handler } from "./fake-server";

export type KeyOwner = keyof typeof authInfo;

interface Captured {
  readonly status: number;
  readonly total?: number;
  readonly body: Readonly<Record<string, unknown>>;
}

const CAPTURED = answers as unknown as Readonly<Record<string, Captured>>;

/** One captured answer's body. */
export function capturedBody(path: string): Record<string, unknown> {
  const answer = CAPTURED[path];
  if (answer === undefined) throw new Error(`no captured answer for ${path}`);
  return structuredClone(answer.body) as Record<string, unknown>;
}

/** The answer to `/auth_info` for a key of `owner`, with other rights where a test hands them. */
export function capturedAuthInfo(owner: KeyOwner, rights?: readonly string[]): Record<string, unknown> {
  const body = structuredClone(authInfo[owner]) as { api_key: { api_key: { rights: unknown } } };
  if (rights !== undefined) body.api_key.api_key.rights = rights;
  return body as unknown as Record<string, unknown>;
}

/** A request the server refused, and how: the names are those of the capture (tests/live/captures.ts). */
export function capturedRefusal(what: keyof typeof refusals) {
  return refusals[what] as {
    readonly route: RouteId;
    readonly ids: RouteIds;
    readonly status: number;
    readonly body: unknown;
  };
}

/** A list of `records` under `member`, one page of it per request; a page past the end is an empty object. */
export function pagedList(member: string, records: readonly unknown[]): Handler {
  return ({ params }): Answer => {
    const limit = Number(params.get("limit"));
    const page = records.slice((Number(params.get("page")) - 1) * limit).slice(0, limit);
    return {
      headers: { "x-total-count": String(records.length) },
      body: page.length === 0 ? {} : { [member]: page },
    };
  };
}

/** Every captured answer, as a key of `owner` is given them: the lists answer nothing to an application's or a gateway's key. */
export function capturedAnswers(owner: KeyOwner): Record<string, Handler> {
  const lists = owner !== "application" && owner !== "gateway";
  return Object.fromEntries([
    ["/auth_info", { body: capturedAuthInfo(owner) }],
    ...Object.entries(CAPTURED).map(([path, { status, total, body }]): [string, Handler] => {
      if (total === undefined) return [path, { status, body }];
      if (!lists && (path === "/applications" || path === "/gateways")) return [path, { body: {} }];
      const [member, records] = Object.entries(body)[0] as [string, readonly unknown[]];
      return [path, pagedList(member, records)];
    }),
  ]);
}
