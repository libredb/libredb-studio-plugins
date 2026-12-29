/**
 * The only module that sends a request. It takes one by its name in the closed table (requests.ts) and sends it over
 * the SDK's byte transport, which is built without a method that writes: never a redirect followed, never the same
 * request twice, but for an entry the server failed on, which may have been closed with its topic at that moment.
 *
 * A request that makes a broker open a topic is sent only with the proof that this run may open it (opening.ts), so a
 * caller that forgot to ask fails here and not at the server.
 *
 * An answer is bounded in bytes, parts, depth and time before it is parsed, and searched for the connection's sign-in.
 * Entries have sockets of their own, so a read of messages holds back no tree.
 */
import type { SocketEgress } from "@libredb/provider-sdk/calls";
import {
  type ByteResponse,
  createByteTransport,
  neverSent,
  type TransportConnectionOptions,
} from "@libredb/provider-sdk/net";
import { MAX_DEPTH, MAX_PARTS, memberOf, parseExact, scan } from "./answer";
import type { ConnectionOptions } from "./connection-options";
import { noAnswerIn, notPulsar, PulsarError, stopped } from "./errors";
import { mayOpen, type Opening } from "./opening";
import { REDIRECTED, reasonOf, refusalOf } from "./refusals";
import { type EntryRequest, type OpeningRequest, type QuietRequest, requestOf, targetOf } from "./requests";
import { TRANSPORT_FAILURES, TransportFailure } from "./transport-failures";
import { HOLDS_SIGN_IN, type Search, searchFor } from "./withheld";

/** Entries asked for side by side, and other requests. */
export const ENTRIES_AT_ONCE = 8;
const OTHERS_AT_ONCE = 4;
const MIB = 1_048_576;
const MAX_ANSWER_MIB = 32;
/** What is kept of one entry. A longer one is cut, since a cell shows far less of it. */
const ENTRY_BYTES = 8 * MIB;
/** How long one entry is waited for: one message that is not answered does not end the page. */
const ENTRY_MS = 10_000;

const TOO_LARGE = `The answer is larger than ${MAX_ANSWER_MIB} MiB, the most one request may take.`;
const TOO_MANY_PARTS = `The answer holds more than ${MAX_PARTS.toLocaleString("en-US")} values, the most one request may take.`;
const TOO_DEEP = `The answer nests deeper than ${MAX_DEPTH} levels, the most one request may take.`;
const NO_TIME = "No time was left to send the request.";
const CLOSED = "The connection was closed before the server answered.";

/** The headers of an entry's answer that say what the message is. */
const ENTRY_HEADERS = [
  "message-id",
  "property",
  "publish-time",
  "event-time",
  "num-batch-message",
  "null-value",
  "is-encrypted",
  "producer-name",
  "sequence-id",
  "partition-key",
  "partition-key-b64-encoded",
  "uncompressed-size",
  "marker-type",
  "txn-aborted",
  "txn-uncommitted",
  "chunk-id",
  "num-chunks-from-msg",
  "total-chunk-msg-size",
].map((name) => `x-pulsar-${name}`);

/** What the server answered for one entry. */
export interface StoredEntry {
  /** By their names in lower case without `x-pulsar-`. */
  readonly headers: ReadonlyMap<string, string>;
  /** Whether a header is longer than what is kept of one. */
  readonly headersCut: boolean;
  readonly body: Buffer;
  /** Whether the body goes on behind what was kept. */
  readonly bodyCut: boolean;
}

/** An entry, or why there is none: its ledger was deleted meanwhile, or the server has no answer for this one. */
export type EntryAnswer = StoredEntry | "gone" | "unanswered";

/** Sends the requests of one call or one run, within its time and until its signal. */
export interface Reader {
  /**
   * The JSON of an answer, null for a setting nobody made, its text where the server answers with a word, or the number
   * alone where no more of it may be taken.
   */
  read(request: QuietRequest): Promise<unknown>;
  open(request: OpeningRequest, opening: Opening): Promise<unknown>;
  entry(request: EntryRequest, opening: Opening): Promise<EntryAnswer>;
}

export interface Client {
  /** `timeLeft` is asked before each request for the most milliseconds it may take. */
  reader(signal: AbortSignal, timeLeft: () => number): Reader;
  readonly search: Search;
  close(): void;
}

/** A text of the SDK's as a sentence another can follow. */
const asSentence = (text: string): string => (/[.!?]$/.test(text) ? text : `${text}.`);

/** The package's failure for a request that did not complete. The SDK's sentence names no more than a runtime's code. */
function worded(failure: TransportFailure, signal: AbortSignal, timeoutMs: number): PulsarError {
  if (signal.aborted) return stopped(signal);
  switch (failure.failureKind) {
    case "timeout":
      return neverSent(failure) ? new PulsarError("timeout", NO_TIME) : noAnswerIn(timeoutMs);
    case "aborted":
      return new PulsarError("connection", CLOSED);
    case "too-large":
      return new PulsarError("byte-budget-refusal", TOO_LARGE);
    case "redirect":
      return new PulsarError("connection", REDIRECTED);
    case "tls":
      return new PulsarError(
        "connection",
        `${asSentence(failure.message)} Check that the port speaks TLS, that the certificate names the host, and that its authority is given under SSL / TLS.`,
      );
    default:
      return new PulsarError("connection", `${asSentence(failure.message)} Check Host, Port and the network path.`);
  }
}

/** The JSON of an answer that is due to be some. */
function parsed(text: string): unknown {
  const { over } = scan(text);
  if (over !== undefined) throw new PulsarError("byte-budget-refusal", over === "parts" ? TOO_MANY_PARTS : TOO_DEEP);
  try {
    return parseExact(text);
  } catch {
    throw notPulsar();
  }
}

/** The same, where it does not repeat what the connection signs in with. */
function shown(text: string, search: Search): unknown {
  const body = parsed(text);
  // An escape hides a text from the search, and the parse has undone it.
  if (search.inText(text) || (/\\[u/]/.test(text) && search.inText(JSON.stringify(body)))) {
    throw new PulsarError("connection", HOLDS_SIGN_IN);
  }
  return body;
}

/** The number that the member `name` of an answer states, in digits or as one, and nothing else of the answer. */
function numberIn(text: string, name: string): number | undefined {
  const value = memberOf(parsed(text), name);
  const digits = typeof value === "number" ? String(value) : value;
  return typeof digits === "string" && /^\d{1,15}$/.test(digits) ? Number(digits) : undefined;
}

/**
 * What is known of an entry by an answer that is no success, or undefined where the run fails with it. A HEAD is
 * answered without the reason, so "gone" is then what it looks like, and the entry itself has to be asked for.
 */
function withoutEntry(
  { status, contentType, bytes }: ByteResponse,
  headOnly: boolean,
): "gone" | "unanswered" | "failed" | undefined {
  if (status === 431) return "unanswered";
  const reason = headOnly ? undefined : reasonOf(bytes);
  if (status === 404 && (headOnly || reason === "Message id not found")) return "gone";
  if (status !== 500) return undefined;
  if (headOnly ? contentType?.startsWith("text/html") !== true : reason?.includes("LastConfirmedEntry") === true) {
    return "gone";
  }
  return reason === undefined ? "unanswered" : "failed";
}

/** The client of one connection. It opens no socket until the first request. */
export function createClient(options: ConnectionOptions, egress: SocketEgress, entryMs = ENTRY_MS): Client {
  const { origin, tls, authorization, secrets } = options;
  const connection: TransportConnectionOptions = {
    origin,
    tls,
    maxSockets: OTHERS_AT_ONCE,
    headers: { "user-agent": "LibreDB-Studio", accept: "*/*" },
    lookup: (host) => egress.lookup(host),
    failures: TRANSPORT_FAILURES,
  };
  const signer =
    authorization === undefined ? {} : { signer: { headerNames: ["authorization"], sign: () => ({ authorization }) } };
  const others = createByteTransport({ ...connection, ...signer });
  const entries = createByteTransport({
    ...connection,
    ...signer,
    maxSockets: ENTRIES_AT_ONCE,
    responseHeaders: { names: ENTRY_HEADERS },
  });
  const search = searchFor(secrets);

  function reader(signal: AbortSignal, timeLeft: () => number): Reader {
    async function send(request: QuietRequest | OpeningRequest | EntryRequest, most = Number.POSITIVE_INFINITY) {
      const { method, path, query } = targetOf(request);
      const timeoutMs = Math.min(timeLeft(), most);
      if (timeoutMs <= 0) throw new PulsarError("timeout", NO_TIME);
      const ofEntry = "entry" in request;
      try {
        const answer = await (ofEntry ? entries : others).request({
          method,
          target: { path, query },
          signal: AbortSignal.any([signal, AbortSignal.timeout(Math.ceil(timeoutMs))]),
          maxResponseBytes: ofEntry ? ENTRY_BYTES : MAX_ANSWER_MIB * MIB,
          ...(ofEntry ? { truncateAt: ENTRY_BYTES } : {}),
        });
        if (answer.contentEncoding !== null && answer.contentEncoding !== "identity") throw notPulsar();
        return answer;
      } catch (error) {
        if (!(error instanceof TransportFailure)) throw error;
        // The time of this one entry is over, and the call still has some.
        const isLate = error.failureKind === "timeout" && !signal.aborted && !neverSent(error);
        if (isLate && timeoutMs === most) return "unanswered";
        throw worded(error, signal, timeoutMs);
      }
    }

    async function answered(request: QuietRequest | OpeningRequest): Promise<unknown> {
      const answer = await send(request);
      if (answer === "unanswered") throw noAnswerIn(timeLeft());
      const { status, bytes } = answer;
      const { setting = false, inWords = false, only } = requestOf(request.name);
      if (setting && bytes.length === 0 && (status === 200 || status === 204)) return null;
      if (status !== 200) throw refusalOf({ status, reason: reasonOf(bytes) }, request);
      const text = bytes.toString("utf8");
      if (only !== undefined) return numberIn(text, only);
      return inWords ? text : shown(text, search);
    }

    function requireOpening(request: OpeningRequest | EntryRequest, opening: Opening): void {
      if (!mayOpen(opening, self, request.topic)) {
        throw new Error("A request that opens a topic was about to be sent without the proof that it may.");
      }
    }

    async function entryOnce(request: EntryRequest): Promise<EntryAnswer | "failed"> {
      const answer = await send(request, entryMs);
      if (answer === "unanswered") return answer;
      const { status, headers, headersTruncated, bytes, truncated } = answer;
      if (status !== 200) {
        const known = withoutEntry(answer, request.name === "entry-head");
        if (known !== undefined) return known;
        throw refusalOf({ status, reason: reasonOf(bytes) }, request);
      }
      return {
        headers: new Map(headers.map(([name, value]) => [name.slice("x-pulsar-".length), value])),
        headersCut: headersTruncated,
        body: bytes,
        bodyCut: truncated,
      };
    }

    const self: Reader = {
      async read(request) {
        if (requestOf(request.name).opens === true) throw new Error("A request that opens a topic is not a quiet one.");
        return answered(request);
      },
      async open(request, opening) {
        requireOpening(request, opening);
        return answered(request);
      },
      async entry(request, opening) {
        requireOpening(request, opening);
        const first = await entryOnce(request);
        const answer = first === "failed" ? await entryOnce(request) : first;
        // The server fails on this one entry, as on one it cannot take apart. The others are read all the same.
        return answer === "failed" ? "unanswered" : answer;
      },
    };
    return self;
  }

  return {
    reader,
    search,
    close() {
      others.close();
      entries.close();
    },
  };
}
