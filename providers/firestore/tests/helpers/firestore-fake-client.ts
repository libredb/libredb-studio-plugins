/**
 * A fake FirestoreClient for the provider-surface unit tests. Every request passes the real closed request table
 * (`buildRequest`) before the handler sees it, so a request the table refuses fails the test as it would fail the
 * provider, and the built request and its send options are recorded for the tests. A handler answers the parsed JSON
 * Firestore would, or throws a failure built by errors.ts's own mapping with the context the code under test sent, so a
 * surface's wording and the credential's redaction are exercised exactly as the transport would exercise them.
 */
import { AnswerList } from "../../src/answer-list";
import { endsInError, type ErrorContext, mapGoogleError, mapTransportFailure, readGoogleError } from "../../src/errors";
import type { FirestoreTarget } from "../../src/names";
import type { CallBase } from "../../src/objects";
import { type BuiltRequest, buildRequest, type FirestoreRequest } from "../../src/requests";
import type { FirestoreAnswer, FirestoreClient, SendOptions } from "../../src/transport";
import { FirestoreTransportFailure } from "../../src/transport-failures";
import { bodyInParts } from "./parts";

export const FAKE_TARGET: FirestoreTarget = Object.freeze({ projectId: "demo-studio", databaseId: "(default)" });
export const FAKE_BASE: CallBase = Object.freeze({ credential: "service_account", secretForms: Object.freeze([]) });
const DOCS = "projects/demo-studio/databases/(default)/documents";

/** The answer `value` of a client's `open`, which Firestore `sent` as that text. */
export function openedAnswer(
  value: unknown,
  request: Pick<FirestoreRequest, "kind">,
  sent = JSON.stringify(value),
): FirestoreAnswer {
  const body = bodyInParts(Buffer.from(sent));
  return new AnswerList(
    {
      body,
      signal: new AbortController().signal,
      stopped: () => new Error("the answer was closed"),
      timed: (wait) => wait,
      check(read) {
        if (endsInError(read)) throw new Error("the fake client was given an answer that ends in an error");
      },
      over() {},
    },
    request.kind === "listDocuments" ? "documents" : null,
  );
}

/** The full name of a document of FAKE_TARGET. */
export const docName = (...segments: string[]): string => [DOCS, ...segments].join("/");

export type FakeHandler = (request: FirestoreRequest, built: BuiltRequest, options: SendOptions) => unknown;

export interface SentRequest {
  readonly request: FirestoreRequest;
  readonly built: BuiltRequest;
  readonly options: SendOptions;
}

export interface FakeFirestore {
  readonly client: FirestoreClient;
  readonly sent: SentRequest[];
}

export function fakeFirestore(handler: FakeHandler, mode: "google" | "emulator" = "google"): FakeFirestore {
  const sent: SentRequest[] = [];
  const client: FirestoreClient = {
    mode,
    target: FAKE_TARGET,
    async send(request, options) {
      const built = buildRequest(FAKE_TARGET, request);
      sent.push({ request, built, options });
      return handler(request, built, options);
    },
    async open(request, options) {
      return openedAnswer(await client.send(request, options), request);
    },
    close() {},
  };
  return { client, sent };
}

const LISTING: ErrorContext = { phase: "listing", credential: "service_account", target: FAKE_TARGET };

/** The error the transport raises for a Google error envelope, mapped by errors.ts under `context`. */
export function googleFailure(
  httpStatus: number,
  status: string,
  message: string,
  context: ErrorContext = LISTING,
  code: number = httpStatus,
): Error {
  return mapGoogleError(readGoogleError(httpStatus, JSON.stringify({ error: { code, status, message } })), context);
}

/**
 * The error the transport raises when an answer passes its cap, mapped by errors.ts under the context that was
 * sent.
 */
export function tooLargeFailure(context: ErrorContext): Error {
  return mapTransportFailure(
    new FirestoreTransportFailure("too-large", "The response passed its size bound."),
    context,
  );
}
