/**
 * The only module that sends a request. It sends a query that passed the gate (gate.ts) to the one path of the
 * connection, over the SDK's text transport: never a redirect followed, never the same query twice. The password ends
 * here: no other module holds the header it is sent in.
 *
 * An answer is handed over as it comes, once its status and its type are those of the protocol.
 */
import type { SocketEgress } from "@libredb/provider-sdk/calls";
import { createTextTransport, endpointUrl, neverSent, type TextAnswerInParts } from "@libredb/provider-sdk/net";
import type { ConnectionOptions } from "./connection-options";
import { brokeOff, configError, notSparql, seconds, SparqlError } from "./errors";
import type { Query } from "./gate";
import { refusalOf } from "./refusals";
import { quotedWords, serverText } from "./server-text";
import { TRANSPORT_FAILURES, TransportFailure } from "./transport-failures";

/** Requests open at once; a further one waits inside its own time. */
const MAX_IN_FLIGHT = 6;
/** What is read of a refusal. */
const MAX_REFUSAL_BYTES = 65_536;
/** The most of an answer that is read whole. */
const MAX_WHOLE_MIB = 4;

/** Says that the server gives no query more rows than this, and is sent only where an answer has as many. */
const MOST_ROWS = "x-sparql-maxrows";
/** Says why an answer is not whole. */
const WHY_PARTIAL = "x-sql-message";

const WEB_PAGE = "The address answers with a web page and no query results. Check Host, Port and Query path.";
const TOO_LARGE = `The answer is larger than ${MAX_WHOLE_MIB} MiB, the most this provider reads at once.`;
const CLOSED = "The connection was closed while the query was out.";
const REDIRECTED =
  "The server answered with a redirect, which is not followed, so the password goes nowhere else. Enter the final address as Host, Port and Query path.";
/** The SDK's words for an answer whose end never came. */
const TRUNCATED = "The server ended the response before it was complete";

export interface Bounds {
  /** Ends the request, and the answer while it is read. */
  readonly signal: AbortSignal;
  /** The time of the call, which a failure names. */
  readonly callMs: number;
}

/** An answer on its way. It is read to its end or closed, since it holds a socket until then. */
export interface QueryAnswer {
  /** The bytes that follow, null at their end. */
  read(): Promise<Buffer | null>;
  /** All of it as one text. */
  rest(): Promise<string>;
  close(): void;
  /** Whether the server ran out of its own time and sent the rows it had by then. */
  readonly isPartial: boolean;
  /** The server's words on that. */
  readonly whyPartial: string | undefined;
  /** The most rows the server gives to one query, where this answer has as many. */
  readonly mostRows: string | undefined;
}

export interface Client {
  /** Whether the connection gives every query a time limit of the server's. */
  readonly statesTimeout: boolean;
  send(query: Query, bounds: Bounds): Promise<QueryAnswer>;
  close(): void;
}

/** The type each form is asked for in. With both, a server picks the one it likes. */
const acceptOf = ({ form }: Query): string =>
  form === "SELECT" || form === "ASK" ? "application/sparql-results+json" : "application/n-triples";

/** Refuses an answer of another type than `accept`. A proxy may have taken the header out, and the text decides then. */
function checkType(contentType: string | null, accept: string): void {
  const type = (contentType ?? "").split(";", 1)[0]?.trim().toLowerCase() ?? "";
  if (type === "" || type === accept) return;
  throw type === "text/html" ? new SparqlError("connection", WEB_PAGE) : notSparql();
}

/** The beginning of a refusal's text. */
async function beginningOf(answer: Pick<TextAnswerInParts, "read" | "close">): Promise<string> {
  const parts: Buffer[] = [];
  let bytes = 0;
  while (bytes < MAX_REFUSAL_BYTES) {
    const part = await answer.read();
    if (part === null) break;
    parts.push(part);
    bytes += part.length;
  }
  answer.close();
  return Buffer.concat(parts).subarray(0, MAX_REFUSAL_BYTES).toString("utf8");
}

/** The least of the numbers in a header, which holds more than one where it came twice. */
function mostOf(header: string): string | undefined {
  if (!/^[0-9]{1,15}(?:, ?[0-9]{1,15})*$/.test(header)) return undefined;
  return String(Math.min(...header.split(",").map(Number)));
}

/** The client of one connection. It opens no socket until the first request. */
export function createClient(options: ConnectionOptions, egress: SocketEgress): Client {
  const { origin, tls, path, parameters, authorization, secretForms } = options;
  const url = endpointUrl(origin, path, configError);
  const transport = createTextTransport({
    origin,
    tls,
    maxSockets: MAX_IN_FLIGHT,
    headers: {
      "user-agent": "LibreDB-Studio",
      ...(authorization === undefined ? {} : { authorization }),
    },
    requestHeaderNames: ["accept"],
    responseHeaderNames: [MOST_ROWS, WHY_PARTIAL],
    lookup: (host) => egress.lookup(host),
    failures: TRANSPORT_FAILURES,
    refusesUpgrade: true,
    reportsUnreachable: true,
  });
  let closed = false;

  /** A failure of the transport as the package words it, any other as it is. */
  const worded = (error: unknown, { callMs }: Bounds): unknown => {
    if (!(error instanceof TransportFailure)) return error;
    const facts = neverSent(error) ? { neverSent: true as const } : {};
    const reason = serverText(error.message, secretForms);
    switch (error.failureKind) {
      case "timeout":
        return new SparqlError("timeout", `The server did not answer within ${seconds(callMs)}.`, facts);
      case "aborted":
        return new SparqlError(closed ? "connection" : "cancelled", CLOSED, facts);
      case "too-large":
        return new SparqlError("byte-budget-refusal", TOO_LARGE);
      case "redirect":
        return new SparqlError("connection", REDIRECTED);
      case "tls":
        return new SparqlError(
          "connection",
          `${reason}. Check that the port speaks TLS, that the certificate names the host, and that its authority is given under SSL / TLS.`,
        );
      default:
        if (error.message.startsWith(TRUNCATED)) return brokeOff();
        return new SparqlError(
          "connection",
          `${reason}. Check Host, Port and the network path${tls === null ? ", and whether the port speaks TLS" : ""}.`,
          facts,
        );
    }
  };

  return {
    statesTimeout: parameters.timeout !== undefined,
    async send(query, bounds) {
      const { signal } = bounds;
      if (closed) throw new SparqlError("connection", CLOSED);
      const wordedOf = async <T>(work: () => Promise<T>): Promise<T> => {
        try {
          return await work();
        } catch (error) {
          throw worded(error, bounds);
        }
      };
      const accept = acceptOf(query);
      const answer = await wordedOf(() =>
        transport.requestInParts({
          method: "POST",
          url,
          form: { query: query.text, ...parameters },
          headers: { accept },
          signal,
        }),
      );
      try {
        const { status, contentType, headers } = answer;
        if (status !== 200 && status !== 206) {
          const text = await wordedOf(() => beginningOf(answer));
          throw refusalOf({ status, contentType, text }, { secretForms });
        }
        checkType(contentType, accept);
        const said = headers[WHY_PARTIAL]?.split("  ", 1)[0];
        return {
          read: () => wordedOf(() => answer.read()),
          rest: () => wordedOf(() => answer.rest(MAX_WHOLE_MIB * 1_048_576)),
          close: () => answer.close(),
          isPartial: status === 206,
          whyPartial: said === undefined ? undefined : quotedWords(said, secretForms),
          mostRows: mostOf(headers[MOST_ROWS] ?? ""),
        };
      } catch (error) {
        answer.close();
        throw error;
      }
    },
    close() {
      closed = true;
      transport.close();
    },
  };
}
