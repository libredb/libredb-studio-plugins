/**
 * The only module that sends a request. It takes a route of the closed table by name (routes.ts) and sends it over the
 * SDK's text transport: never a redirect followed, never an address of an answer dialled. A request is sent once more
 * only where Dgraph took the token of a user no longer, which it says before it does anything.
 *
 * The credential ends here: no other module holds the headers it is sent in.
 */
import type { SocketEgress } from "@libredb/provider-sdk/calls";
import { createTextTransport, endpointUrl, type TextAnswerInParts } from "@libredb/provider-sdk/net";
import { isObject, memberOf, wholeJsonOf } from "./answer";
import type { ConnectionOptions } from "./connection-options";
import { asSentence, brokeOff, configError, DgraphError, notDgraph, seconds, sessionClosed } from "./errors";
import { failureIn, quotedText, refusalOf } from "./refusals";
import { bodyOf, type DgraphRequest, targetOf } from "./routes";
import type { AnswerBody } from "./rows";
import { secretForms, serverText } from "./server-text";
import { createTokens } from "./sign-in";
import { TRANSPORT_FAILURES, TransportFailure } from "./transport-failures";

/** Requests open at once; a further one waits inside its own time. */
const MAX_IN_FLIGHT = 6;
const MIB = 1_048_576;
/** The most of an answer that is read whole. */
const MAX_WHOLE_MIB = 32;
/** What is read of a refusal. */
const MAX_REFUSAL_BYTES = 65_536;
/** What tells an answer that says a failure, which Dgraph writes in front of everything else. */
const FAILS = '{"errors":';
/** The most the sign-in of a user takes, which the first one after the start of a server needs seconds of. */
const LOGIN_TIMEOUT_MS = 10_000;

const TOO_LARGE = `The answer is larger than ${MAX_WHOLE_MIB} MiB, the most this provider reads at once.`;
const CANCELLED = "The request was cancelled.";
const CLOSED_MEANWHILE = "The connection was closed before Dgraph answered.";
/** Behind the close the tokens are forgotten, so no text can be looked through for them. */
const LEFT_OUT = "(the server's text was left out because the connection is closed)";
const REDIRECTED =
  "The server answered with a redirect, which is not followed, so the sign-in goes nowhere else. Enter the final address as Host, Port and Path prefix.";
const NOT_HTTP =
  "The answer is not one of HTTP. Port takes the HTTP port of the Alpha, 8080 unless configured otherwise, and not its gRPC port.";
const TOO_SLOW =
  "Narrow the query or raise Query Timeout. Where every query waits, look whether the cluster has its Zero.";
/** For a question of the package's own, which is short and which the user did not write. */
const NO_ANSWER = "Check Host, Port and the network path. Where they are right, look whether the cluster has its Zero.";
/** The SDK's words for an answer whose end never came. */
const TRUNCATED = "The server ended the response before it was complete";

/** What ends a request. */
export interface Bounds {
  /** Ends the request, and the answer while it is read. */
  readonly signal: AbortSignal;
  /** The time of the call, which a failure names. */
  readonly callMs: number;
}

/** What is asked for and read whole. */
type Whole = Exclude<DgraphRequest, { readonly route: "query" | "login" }>;

export interface Client {
  /** The JSON of a whole answer; the text of the metrics as it is. */
  ask(request: Whole, bounds: Bounds): Promise<unknown>;
  /** The `data` of a query that is read whole. */
  data(text: string, bounds: Bounds): Promise<unknown>;
  /** A query's answer as it comes. It is read to its end or closed, since it holds a socket until then. */
  query(text: string, bounds: Bounds): Promise<AnswerBody>;
  /** The failure for `said`, the JSON of what the answer to the query `text` says went wrong. */
  failed(text: string, said: string): DgraphError;
  /** `text` of an answer as a sentence may repeat it: withheld where it holds the credential. */
  filtered(text: string): string;
  close(): void;
}

/** An answer with the parts of it that were read already in front of the others. */
function withParts(read: readonly Buffer[], answer: Pick<TextAnswerInParts, "read" | "close">): AnswerBody {
  const first = [...read];
  return {
    read: async () => first.shift() ?? (await answer.read()),
    close() {
      first.length = 0;
      answer.close();
    },
  };
}

/** The client of one connection. It opens no socket until the first request. */
export function createClient(options: ConnectionOptions, egress: SocketEgress): Client {
  const { origin, tls, authority, basePath, signIn } = options;
  const transport = createTextTransport({
    origin,
    tls,
    authority,
    maxSockets: MAX_IN_FLIGHT,
    headers: {
      "user-agent": "LibreDB-Studio",
      // A server with a security token of its own reads the first, and a proxy the second.
      ...(signIn.by === "token" ? { "x-dgraph-authtoken": signIn.token, authorization: `Bearer ${signIn.token}` } : {}),
    },
    requestHeaderNames: ["x-dgraph-accesstoken"],
    lookup: (host) => egress.lookup(host),
    failures: TRANSPORT_FAILURES,
    refusesUpgrade: true,
    reportsUnreachable: true,
  });
  const typed = signIn.by === "token" ? [signIn.token] : signIn.by === "user" ? [signIn.password] : [];
  const tokens = signIn.by === "user" ? createTokens(() => login(signIn)) : undefined;
  let closed = false;

  const formsNow = (): readonly string[] => secretForms([...typed, ...(tokens?.had() ?? [])]);
  const asked = (request: DgraphRequest) => ({ request, signIn: signIn.by, secretForms: formsNow() });

  /** A failure of the transport as the package words it, any other as it is. */
  function worded(error: unknown, request: DgraphRequest, callMs: number): unknown {
    if (!(error instanceof TransportFailure)) return error;
    const reason = asSentence(quotedText(error.message, asked(request).secretForms));
    switch (error.failureKind) {
      case "timeout": {
        const sentence = `Dgraph did not answer within ${seconds(callMs)}.`;
        if (request.route !== "query") return new DgraphError("timeout", sentence);
        return new DgraphError("timeout", `${sentence} ${request.isOwn === true ? NO_ANSWER : TOO_SLOW}`);
      }
      case "aborted":
        return closed ? new DgraphError("connection", CLOSED_MEANWHILE) : new DgraphError("cancelled", CANCELLED);
      case "too-large":
        return new DgraphError("byte-budget-refusal", TOO_LARGE);
      case "redirect":
        return new DgraphError("connection", REDIRECTED);
      case "tls":
        return new DgraphError(
          "connection",
          `${reason} Check that the port speaks TLS, that the certificate names the host, and that its authority is given under SSL / TLS.`,
        );
      default:
        if (error.message.startsWith(TRUNCATED)) return brokeOff();
        // The code of the parser that reads an answer's head.
        if (error.message.includes("(HPE_")) return new DgraphError("connection", NOT_HTTP);
        return new DgraphError("connection", `${reason} Check Host, Port, SSL / TLS and the network path.`);
    }
  }

  async function login(as: Extract<ConnectionOptions["signIn"], { by: "user" }>): Promise<unknown> {
    const { user, password, namespace } = as;
    const request = { route: "login", user, password, namespace } as const;
    const bounds = { signal: AbortSignal.timeout(LOGIN_TIMEOUT_MS), callMs: LOGIN_TIMEOUT_MS };
    const body = await whole(await once(request, bounds), request);
    return memberOf(memberOf(memberOf(memberOf(body, "data"), "login"), "response"), "accessJWT");
  }

  /** Sends `request`, and answers what came of it, wording whatever goes wrong while it is read too. */
  async function once(request: DgraphRequest, bounds: Bounds, token?: string): Promise<AnswerBody> {
    const { method, path, params } = targetOf(request);
    const body = bodyOf(request);
    const wordedOf = async <T>(work: Promise<T>): Promise<T> => {
      try {
        return await work;
      } catch (error) {
        throw worded(error, request, bounds.callMs);
      }
    };
    const answer = await wordedOf(
      transport.requestInParts({
        method,
        url: endpointUrl(origin, `${basePath}${path}`, configError, params),
        ...(body === undefined ? {} : { body }),
        ...(token === undefined ? {} : { headers: { "x-dgraph-accesstoken": token } }),
        signal: bounds.signal,
      }),
    );
    const read = () => wordedOf(answer.read());
    try {
      if (answer.status !== 200) {
        throw refusalOf(answer.status, await beginningOf({ read }), asked(request));
      }
      return { read, close: () => answer.close() };
    } catch (error) {
      answer.close();
      throw error;
    }
  }

  /** The JSON of a whole answer, whose failure is thrown. */
  async function whole(answer: AnswerBody, request: DgraphRequest): Promise<unknown> {
    const text = await restOf(answer, MAX_WHOLE_MIB * MIB, () => new DgraphError("byte-budget-refusal", TOO_LARGE));
    if (request.route === "metrics" && !text.trimStart().startsWith("{")) return text;
    const body = wholeJsonOf(text);
    const errors = memberOf(body, "errors");
    if (errors !== undefined) throw failureIn(errors, asked(request));
    if (!isObject(body) && !Array.isArray(body)) throw notDgraph();
    return body;
  }

  /** The answer to a query with its first bytes looked at, which say whether it failed. */
  async function begun(answer: AnswerBody, request: DgraphRequest): Promise<AnswerBody> {
    const read: Buffer[] = [];
    let bytes = 0;
    while (bytes < FAILS.length) {
      // oxlint-disable-next-line no-await-in-loop -- each part follows the one before.
      const part = await answer.read();
      if (part === null) break;
      read.push(part);
      bytes += part.length;
    }
    const all = withParts(read, answer);
    if (!Buffer.concat(read).toString("latin1").startsWith(FAILS)) return all;
    const body = wholeJsonOf(await restOf(all, MIB, notDgraph));
    throw failureIn(memberOf(body, "errors"), asked(request));
  }

  /** Sends `request` with the token of now, and once more with a new one where Dgraph takes that no longer. */
  async function send<T>(
    request: DgraphRequest,
    bounds: Bounds,
    finish: (answer: AnswerBody) => Promise<T>,
  ): Promise<T> {
    if (closed) throw sessionClosed();
    const attempt = async (isLast: boolean): Promise<T> => {
      const token = await tokens?.get(bounds.signal).catch((error: unknown) => {
        throw bounds.signal.aborted ? worded(stopOf(bounds.signal), request, bounds.callMs) : error;
      });
      let answer: AnswerBody | undefined;
      try {
        answer = await once(request, bounds, token);
        return await finish(answer);
      } catch (error) {
        answer?.close();
        const isRefused = error instanceof DgraphError && error.facts.isTokenRefused === true;
        if (tokens === undefined || token === undefined || !isRefused) throw error;
        tokens.refused(token);
        if (isLast) throw error;
        return attempt(true);
      }
    };
    return attempt(false);
  }

  return {
    ask: (request, bounds) => send(request, bounds, (answer) => whole(answer, request)),
    async data(text, bounds) {
      const request = { route: "query", text, isOwn: true } as const;
      const data = memberOf(await send(request, bounds, (answer) => whole(answer, request)), "data");
      if (!isObject(data)) throw notDgraph();
      return data;
    },
    query(text, bounds) {
      const request = { route: "query", text } as const;
      return send(request, bounds, (answer) => begun(answer, request));
    },
    failed(text, said) {
      if (closed) return new DgraphError("connection", CLOSED_MEANWHILE);
      return failureIn(wholeJsonOf(said), asked({ route: "query", text }));
    },
    filtered: (text) => (closed ? LEFT_OUT : serverText(text, formsNow())),
    close() {
      closed = true;
      tokens?.close();
      transport.close();
    },
  };
}

/** The stop of a request that was not sent yet, as the transport says it of one that was. */
function stopOf({ reason }: AbortSignal): TransportFailure {
  const isTimeout = reason instanceof DOMException && reason.name === "TimeoutError";
  return new TransportFailure(isTimeout ? "timeout" : "aborted", "");
}

/** The beginning of a refusal's text. */
async function beginningOf(answer: Pick<AnswerBody, "read">): Promise<string> {
  const parts: Buffer[] = [];
  for (let bytes = 0; bytes < MAX_REFUSAL_BYTES;) {
    // oxlint-disable-next-line no-await-in-loop -- each part follows the one before.
    const part = await answer.read();
    if (part === null) break;
    parts.push(part);
    bytes += part.length;
  }
  return Buffer.concat(parts).subarray(0, MAX_REFUSAL_BYTES).toString("utf8");
}

/** All that is left of `answer` as one text, which is refused by `tooLarge` where it has more than `most` bytes. */
async function restOf(answer: AnswerBody, most: number, tooLarge: () => DgraphError): Promise<string> {
  const parts: Buffer[] = [];
  let bytes = 0;
  for (;;) {
    // oxlint-disable-next-line no-await-in-loop -- each part follows the one before.
    const part = await answer.read();
    if (part === null) break;
    bytes += part.length;
    if (bytes > most) throw tooLarge();
    parts.push(part);
  }
  answer.close();
  return Buffer.concat(parts).toString("utf8");
}
