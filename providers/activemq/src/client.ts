/**
 * The only module that sends a request. It takes requests of the closed table (requests.ts) and sends them to the one
 * address of the bridge, several of them as one list: never a redirect followed, never the same request twice.
 *
 * An answer is bounded in bytes, parts, depth and time before it is parsed. The password ends here: no other
 * module holds the header it is sent in.
 */
import type { SocketEgress } from "@libredb/provider-sdk/calls";
import { createTextTransport, endpointUrl } from "@libredb/provider-sdk/net";
import { isObject, parseAnswer } from "./answer";
import { BOUNDS } from "./bounds";
import type { ConnectionOptions } from "./connection-options";
import { ActivemqError, configError, notBridge } from "./errors";
import { noBridge, type RefusalContext, refusalOfReply, refusalOfStatus } from "./refusals";
import { type Before, signInOf } from "./refused-sign-ins";
import type { BridgeRequest } from "./requests";
import { serverText } from "./server-text";
import { TRANSPORT_FAILURES, TransportFailure } from "./transport-failures";

/** What ends a request: the caller's signal, and the most milliseconds it may take. */
export interface RequestBounds {
  readonly signal: AbortSignal;
  readonly timeoutMs: number;
  /** The most its whole call may take, which a failure names where a request ran out of what was left of it. */
  readonly callMs?: number;
}

/** What the bridge answered to one request: its value, or why there is none. */
export type Reply =
  | { readonly value: unknown; readonly refusal?: undefined }
  | { readonly value?: undefined; readonly refusal: ActivemqError };

/** Sends requests together, within the time and the signal of the call they are for, and answers each in its place. */
export type Ask = (...requests: readonly BridgeRequest[]) => Promise<readonly Reply[]>;

export interface Client {
  ask(requests: readonly BridgeRequest[], bounds: RequestBounds): Promise<readonly Reply[]>;
  close(): void;
}

/** The value of a reply, or its refusal thrown. */
export function valueOf(reply: Reply | undefined): unknown {
  if (reply === undefined) throw notBridge();
  if (reply.refusal !== undefined) throw reply.refusal;
  return reply.value;
}

const TOO_LARGE = `The answer is larger than ${BOUNDS.answerMib} MiB.`;
const ASK_FOR_LESS = " Lower limit, or pick messages with where.";
const CLOSED = "The connection was closed before the request was sent.";
const CANCELLED = "The request was cancelled.";
const HOLDS_CREDENTIAL = "The answer repeats the password this connection signs in with, so it is not shown.";
const MAY_BE_PLAIN = " Check Host and Port, and that the port speaks TLS.";
const READS_ALL = " A filter reads the whole queue.";

/** A seconds count as a sentence says it. */
function seconds(ms: number): string {
  const count = Math.max(1, Math.round(ms / 1_000));
  return `${count} second${count === 1 ? "" : "s"}`;
}

const noAnswerWithin = (ms: number): string => `The broker did not answer within ${seconds(ms)}.`;

interface Sent {
  readonly requests: readonly BridgeRequest[];
  readonly callMs: number;
  readonly overTls: boolean;
  readonly context: RefusalContext;
}

const looks = ({ id }: BridgeRequest): boolean => id === "browse" || id === "browseWhere";

/** What makes the answer to `requests` smaller, where a person can. */
const askForLess = (requests: readonly BridgeRequest[]): string => (requests.some(looks) ? ASK_FOR_LESS : "");

/** The package's failure for a request that did not complete. */
function worded(failure: TransportFailure, { requests, callMs, overTls, context }: Sent): ActivemqError {
  const reason = serverText(failure.message, context.secretForms);
  switch (failure.failureKind) {
    case "timeout": {
      const more =
        context.product.filterReadsAll && requests.some(({ id }) => id === "browseWhere")
          ? READS_ALL
          : context.opening && overTls
            ? MAY_BE_PLAIN
            : "";
      return new ActivemqError("timeout", `${noAnswerWithin(callMs)}${more}`);
    }
    case "aborted":
      return new ActivemqError("cancelled", CANCELLED);
    case "too-large":
      return new ActivemqError("byte-budget-refusal", `${TOO_LARGE}${askForLess(requests)}`);
    case "redirect":
      return noBridge(context);
    case "tls":
      return new ActivemqError(
        "connection",
        `${reason}. Check that the port speaks TLS, that the certificate names the host, and that its authority is given under SSL / TLS.`,
      );
    default:
      return new ActivemqError(
        "connection",
        `${reason}. Check Host, Port and the network path${overTls ? "" : ", and whether the port speaks TLS"}.`,
      );
  }
}

/** The replies of an answer, in the order of the requests. */
function repliesOf(data: unknown, requests: readonly BridgeRequest[], context: RefusalContext): readonly Reply[] {
  const replies = requests.length === 1 ? [data] : data;
  if (!Array.isArray(replies) || replies.length !== requests.length) throw notBridge();
  return requests.map((request, at): Reply => {
    const reply: unknown = replies[at];
    if (!isObject(reply) || typeof reply.status !== "number") throw notBridge();
    if (reply.status !== 200) return { refusal: refusalOfReply(reply, request, context) };
    if (!Object.hasOwn(reply, "value")) throw notBridge();
    return { value: reply.value };
  });
}

const isPage = (text: string): boolean => text.trimStart().startsWith("<");

/** The client of one connection. It opens no socket until the first request. */
export function createClient(options: ConnectionOptions, egress: SocketEgress): Client {
  const { origin, tls, product, bridgePath, sentOrigin, authorization, secretForms, withheld } = options;
  const transport = createTextTransport({
    origin,
    tls,
    maxSockets: BOUNDS.inFlight,
    headers: {
      "user-agent": "LibreDB-Studio",
      accept: "application/json",
      origin: sentOrigin,
      authorization,
    },
    lookup: (host) => egress.lookup(host),
    failures: TRANSPORT_FAILURES,
    refusesUpgrade: true,
    reportsUnreachable: true,
  });
  const url = endpointUrl(origin, `${bridgePath}/`, configError);
  const signIn = signInOf(options.account, options.password);
  let closed = false;

  return {
    async ask(requests, { signal, timeoutMs, callMs = timeoutMs }) {
      if (closed) throw new ActivemqError("connection", CLOSED);
      if (signal.aborted) throw new ActivemqError("cancelled", CANCELLED);
      if (timeoutMs <= 0) throw new ActivemqError("timeout", noAnswerWithin(callMs));
      const opening = requests.some(({ id }) => id === "open");
      const context = { product, bridgePath, sentOrigin, secretForms, opening };
      // Whole milliseconds, the only ones Node.js takes for a timer of a signal.
      const ending = AbortSignal.any([signal, AbortSignal.timeout(Math.ceil(timeoutMs))]);
      const bodies = requests.map(({ body }) => body);

      const send = async (): Promise<readonly Reply[]> => {
        try {
          const { status, text, retryAfter } = await transport.request({
            method: "POST",
            url,
            body: JSON.stringify(bodies.length === 1 ? bodies[0] : bodies),
            signal: ending,
            maxResponseBytes: BOUNDS.answerMib * 1_048_576,
          });
          if (status !== 200) throw refusalOfStatus({ status, text, retryAfter }, context);
          if (opening && isPage(text)) throw noBridge(context);
          if (withheld.some((form) => text.includes(form))) throw new ActivemqError("connection", HOLDS_CREDENTIAL);
          return repliesOf(parseAnswer(text, askForLess(requests)), requests, context);
        } catch (error) {
          throw error instanceof TransportFailure
            ? worded(error, { requests, callMs, overTls: tls !== null, context })
            : error;
        }
      };
      /**
       * Waits for another request's sign-in, and no longer than this one may take. Only an opening behind an opening waits
       * to its end: any other request goes on after a second, since the one before it may be a look that takes long, and a
       * refusal comes before a look begins.
       */
      const behind = async ({ answer, isOpening }: Before): Promise<void> => {
        const enough = opening && isOpening ? ending : AbortSignal.any([ending, AbortSignal.timeout(BOUNDS.behindMs)]);
        const ended = new Promise<void>((resolve) => {
          if (enough.aborted) resolve();
          enough.addEventListener("abort", () => resolve(), { once: true });
        });
        await Promise.race([
          answer.then(
            () => undefined,
            () => undefined,
          ),
          ended,
        ]);
        if (signal.aborted) throw new ActivemqError("cancelled", CANCELLED);
        if (ending.aborted) throw new ActivemqError("timeout", noAnswerWithin(callMs));
      };
      return signIn.send(behind, send, opening);
    },
    close() {
      closed = true;
      transport.close();
    },
  };
}
