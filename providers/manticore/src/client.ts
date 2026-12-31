/**
 * The only module that sends a request, over the SDK's text transport: always `POST /sql?mode=raw` with the statement
 * in a form, never a redirect followed, never the same request twice.
 *
 * The server keeps a session for each connection, so a run of the editor has a transport of its own with one socket,
 * and what one statement sets reaches no other. The tree and the panels share another one, and what ends a statement
 * has a third.
 *
 * An answer is read whole, bounded in bytes before it is read. The password ends here: no other module holds the header
 * it is sent in.
 */
import type { SocketEgress } from "@libredb/provider-sdk/calls";
import { createTextTransport, endpointUrl, neverSent } from "@libredb/provider-sdk/net";
import { type ResultSet, readAnswer } from "./answer";
import type { ConnectionOptions } from "./connection-options";
import { asSentence, configError, ManticoreError, notManticore } from "./errors";
import { quotedText, refusalOf } from "./refusals";
import { refuseInternal } from "./text";
import { TRANSPORT_FAILURES, TransportFailure } from "./transport-failures";

const PATH = "/sql";

/** Requests of the tree and the panels open at once; a further one waits inside its own time. */
const MAX_IN_FLIGHT = 4;
const MAX_STOPS = 2;
const MIB = 1_048_576;
/** The most bytes of one answer, by what is asked for: one value, a list of the package's own, the editor's rows. */
const MOST_BYTES = Object.freeze({ value: MIB / 16, list: 8 * MIB, rows: 32 * MIB });

/** What a runtime calls a connection that never came to be, so nothing was sent over it. */
const NO_CONNECTION = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN"]);
/** A certificate that was refused, which ends a connection before a request is written to it. */
const CERTIFICATE_REFUSED = /^(?:ERR_TLS_CERT_|CERT_|DEPTH_ZERO_|SELF_SIGNED_|UNABLE_TO_|INVALID_CA|HOSTNAME_MISMATCH)/;

/** What ends a request, and the most bytes its answer may have. */
export interface RequestBounds {
  readonly signal: AbortSignal;
  /** Ends the request only until it can be written to a connection. */
  readonly signalUntilSent?: AbortSignal;
  /** The most milliseconds it may take; without it, `signal` alone ends it. */
  readonly timeoutMs?: number;
  readonly most: keyof typeof MOST_BYTES;
}

export interface Answer {
  readonly sets: readonly ResultSet[];
  readonly bytes: number;
}

/** Sends one statement within the time and the signal of the call it is for. */
export type Send = (sql: string) => Promise<Answer>;

/** One connection of the server's, with a session of its own. */
export interface Line {
  send(sql: string, bounds: RequestBounds): Promise<Answer>;
  close(): void;
}

export interface Client extends Line {
  /** `send` over sockets of its own, so what ends a statement goes out while every other socket is taken. */
  sendStop(sql: string, bounds: RequestBounds): Promise<Answer>;
  /** A connection for one run. */
  line(): Line;
  /** Whether the server answers `sql` to a request without the sign-in. */
  answersWithoutSignIn(sql: string, bounds: RequestBounds): Promise<boolean>;
}

const TOO_LARGE = {
  value: "The server answered with more than one value, so this is no answer of Manticore's. Check Host and Port.",
  list: "This list is larger than 8 MiB, the most this package reads of one.",
  rows: "This answer is larger than 32 MiB, the most this package reads. Ask for fewer rows or name the columns.",
} as const;
const CLOSED = "The connection was closed while the request was out.";
const REDIRECTED =
  "The server answered with a redirect, which is not followed, so the password goes nowhere else. Enter the final address as Host and Port.";
const HOLDS_CREDENTIAL =
  "The server's answer repeats the Authorization header this connection signs in with, so it is not shown.";

/** A seconds count as a sentence says it. */
function seconds(ms: number): string {
  const count = Math.max(1, Math.round(ms / 1_000));
  return `${count.toLocaleString("en-US")} second${count === 1 ? "" : "s"}`;
}

/** The client of one connection. It opens no socket until the first request. */
export function createClient(options: ConnectionOptions, egress: SocketEgress): Client {
  const { origin, tls, authorization, secretForms } = options;
  const transportOf = (maxSockets: number, signIn: string | undefined) =>
    createTextTransport({
      origin,
      tls,
      maxSockets,
      headers: {
        "user-agent": "LibreDB-Studio",
        accept: "application/json",
        ...(signIn === undefined ? {} : { authorization: signIn }),
      },
      lookup: (host) => egress.lookup(host),
      failures: TRANSPORT_FAILURES,
      refusesUpgrade: true,
      reportsUnreachable: true,
    });
  const shared = transportOf(MAX_IN_FLIGHT, authorization);
  const stops = transportOf(MAX_STOPS, authorization);
  const lines = new Set<Line>();
  let closed = false;
  const credential = authorization?.slice("Basic ".length);
  const url = endpointUrl(origin, PATH, configError, new URLSearchParams({ mode: "raw" }));

  const worded = (error: unknown, { timeoutMs = 0, most }: RequestBounds): unknown => {
    if (!(error instanceof TransportFailure)) return error;
    const reason = asSentence(quotedText(error.message, secretForms));
    const lost = (kind: ManticoreError["kind"], sentence: string) =>
      new ManticoreError(kind, sentence, { unsettled: true, neverSent: neverSent(error) });
    switch (error.failureKind) {
      case "timeout":
        return lost("timeout", `The server did not answer within ${seconds(timeoutMs)}.`);
      case "aborted":
        return closed ? lost("connection", CLOSED) : lost("cancelled", "The request was cancelled.");
      case "too-large":
        return lost("byte-budget-refusal", TOO_LARGE[most]);
      case "redirect":
        return lost("connection", REDIRECTED);
      case "tls":
        return new ManticoreError(
          "connection",
          `${reason} Check that the port speaks TLS, that the certificate names the host, and that its authority is given under SSL / TLS.`,
          { unsettled: !CERTIFICATE_REFUSED.test(error.code ?? "") },
        );
      case "unreachable":
        return new ManticoreError("connection", `${reason} Check Host, Port and the network path.`);
      default:
        return new ManticoreError("connection", `${reason} Check Host, Port and the network path.`, {
          unsettled: !NO_CONNECTION.has(error.code ?? ""),
        });
    }
  };

  const sendOver =
    (transport: typeof shared): Line["send"] =>
    async (sql, bounds) => {
      const { signal, signalUntilSent, timeoutMs, most } = bounds;
      refuseInternal(sql);
      if (timeoutMs !== undefined && timeoutMs <= 0) {
        throw new ManticoreError("timeout", "No time was left to send the request.", { neverSent: true });
      }
      try {
        const { status, text } = await transport.request({
          method: "POST",
          url,
          form: { query: sql },
          signal:
            timeoutMs === undefined ? signal : AbortSignal.any([signal, AbortSignal.timeout(Math.ceil(timeoutMs))]),
          ...(signalUntilSent === undefined ? {} : { signalUntilSent }),
          maxResponseBytes: MOST_BYTES[most],
        });
        const answer = readAnswer(text);
        if ("error" in answer) throw refusalOf({ status, error: answer.error }, secretForms);
        if (status !== 200) throw notManticore();
        if (credential !== undefined && text.includes(credential)) {
          throw new ManticoreError("connection", HOLDS_CREDENTIAL, { unsettled: true });
        }
        return { sets: answer.sets, bytes: Buffer.byteLength(text, "utf8") };
      } catch (error) {
        throw worded(error, bounds);
      }
    };

  return {
    send: sendOver(shared),
    sendStop: sendOver(stops),
    line() {
      const transport = transportOf(1, authorization);
      const line: Line = {
        send: sendOver(transport),
        close() {
          lines.delete(line);
          transport.close();
        },
      };
      if (closed) transport.close();
      else lines.add(line);
      return line;
    },
    async answersWithoutSignIn(sql, bounds) {
      const transport = transportOf(1, undefined);
      try {
        await sendOver(transport)(sql, bounds);
        return true;
      } catch (error) {
        if (error instanceof ManticoreError && error.kind === "authentication") return false;
        throw error;
      } finally {
        transport.close();
      }
    },
    close() {
      closed = true;
      for (const line of [...lines]) line.close();
      shared.close();
      stops.close();
    },
  };
}
