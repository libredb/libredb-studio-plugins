/**
 * The fake server answering what ChirpStack 4.20.2 answered: tests/fixtures/chirpstack-4.20.2/answers.json, captured by
 * tests/live/chirpstack-live.ts with `--capture`, every key and token replaced (the README beside it says how).
 *
 * A capture is found by the kind of key that asked, its method and its request without the paging and the range. Paging
 * is applied here to the whole captured list, as ChirpStack was measured to apply it: `limit` 0 answers the total alone.
 */
import answers from "../fixtures/chirpstack-4.20.2/answers.json" with { type: "json" };
import { ADMIN_KEY, LOGIN_TOKEN, TENANT_KEY } from "./connection";
import { type Answers, readRequest, status } from "./fake-server";

interface Capture {
  readonly key: string;
  readonly method: string;
  readonly request: object;
  readonly answer?: unknown;
  readonly entries?: readonly object[];
  readonly code?: number;
  readonly details?: string;
}

/** The identifiers of the fixture's objects. */
export const IDS = answers.ids;

const CAPTURES: readonly Capture[] = [...answers.calls, ...answers.streams];
const KEYS: Readonly<Record<string, string>> = {
  [`Bearer ${TENANT_KEY}`]: "tenant",
  [`Bearer ${ADMIN_KEY}`]: "admin",
  [`Bearer ${LOGIN_TOKEN}`]: "login",
};

function identity(method: string, request: object): string {
  const { limit: _limit, offset: _offset, start: _start, end: _end, ...asked } = readRequest(method, request);
  return `${method} ${JSON.stringify(asked)}`;
}

const BY_IDENTITY = new Map(
  CAPTURES.map((capture) => [`${capture.key} ${identity(capture.method, capture.request)}`, capture]),
);

/** What ChirpStack answered this request. */
export function captured(key: "tenant" | "admin" | "login", method: string, request: object): Capture {
  const found = BY_IDENTITY.get(`${key} ${identity(method, request)}`);
  if (found === undefined) throw new Error(`no capture for ${key} ${identity(method, request)}`);
  return found;
}

function replay(method: string) {
  return (request: Record<string, unknown>, authorization: unknown): unknown => {
    const key = KEYS[String(authorization)];
    if (key === undefined) throw status(16, "InvalidToken");
    const found = captured(key as "tenant", method, request);
    if (found.code !== undefined) throw status(found.code, found.details);
    if (found.entries !== undefined) return found.entries;
    if (!method.endsWith(".List")) return found.answer;
    const { result, total_count } = found.answer as { result: unknown[]; total_count: number };
    const from = Number(request.offset);
    return { total_count, result: result.slice(from, from + Number(request.limit)) };
  };
}

/** Every captured method, answering its captures. */
export function capturedAnswers(): Answers {
  return Object.fromEntries(
    [...new Set(CAPTURES.map(({ method }) => method))].map((method) => [method, replay(method)]),
  );
}
