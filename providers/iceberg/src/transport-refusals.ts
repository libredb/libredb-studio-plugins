/** What a request that did not complete becomes, whichever of the connection's servers it was for. */
import { neverSent } from "@libredb/provider-sdk/net";
import { asSentence, IcebergError } from "./errors";
import { quotedText } from "./refusals";
import { tlsRefusal } from "./tls-failure";
import type { TransportFailure } from "./transport-failures";

export interface About {
  /** The forms of the connection's secrets. */
  readonly forms: readonly string[];
  /** Whether the connection has a client certificate, undefined where it has no TLS. */
  readonly hasCertificate: boolean | undefined;
  /** What to look at where the server was not reached, and where its TLS failed. */
  readonly lookAt: string;
  readonly lookAtTls: string;
  /** How long it may have taken. */
  readonly timeoutMs?: number;
}

const REDIRECTED =
  "The server answered with a redirect, which is not followed, so that no secret goes to another address. Enter the final address.";
const CANCELLED = "The request was cancelled.";

/** A seconds count as a sentence says it. */
function seconds(ms: number): string {
  const count = Math.max(1, Math.round(ms / 1_000));
  return `${count.toLocaleString("en-US")} second${count === 1 ? "" : "s"}`;
}

export function transportRefusal(failure: TransportFailure, about: About): IcebergError {
  const { failureKind, code, message } = failure;
  const { forms, hasCertificate, lookAt, lookAtTls, timeoutMs } = about;
  const handshake = hasCertificate === undefined || code === undefined ? undefined : tlsRefusal(code, hasCertificate);
  if (handshake !== undefined) return new IcebergError(handshake.kind, `${handshake.sentence} ${lookAtTls}`);
  switch (failureKind) {
    case "timeout": {
      const time = timeoutMs === undefined ? "in time" : `within ${seconds(timeoutMs)}`;
      return neverSent(failure)
        ? new IcebergError("timeout", `The request could not be sent ${time}. ${lookAt}`)
        : new IcebergError("timeout", `The server did not answer ${time}.`);
    }
    case "aborted":
      return new IcebergError("cancelled", CANCELLED);
    case "redirect":
      return new IcebergError("connection", REDIRECTED);
    default:
      return new IcebergError("connection", `${asSentence(quotedText(message, forms))} ${lookAt}`);
  }
}
