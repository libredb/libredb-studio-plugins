/**
 * The open: what the target serves, then one authenticated read that proves the connection.
 *
 * Capabilities proves nothing about the credential, since targets answer it to anyone, so the open also subscribes
 * once to the root and asks for no values: the smallest read every target that serves Subscribe can answer, and one it
 * must authorise. A target may refuse that form, which is told apart from a refused credential by the status and is
 * kept as "not proved" rather than passed over.
 */
import type { CallContext } from "@libredb/provider-sdk/calls";
import type { GnmiConnectionOptions } from "./connection-options";
import { OPEN_STEP_MS } from "./constants";
import { CallFailure, failureOf } from "./error-table";
import { GnmiFailure } from "./errors";
import type { GnmiCapabilities, GnmiClient, GnmiEncoding } from "./grpc-client";
import { visible } from "./paths";
import { type CredentialProof, type GnmiSession, type StepTime, stepTime } from "./session";

/** In the order the package prefers them: JSON whose 64-bit numbers are text, plain JSON, one typed value per leaf. */
const ENCODINGS: readonly GnmiEncoding[] = ["JSON_IETF", "JSON", "PROTO"];

/** The statuses that refuse the check's form and say nothing of the credential. */
const FORM_REFUSED: ReadonlySet<string> = new Set(["invalid-argument", "unimplemented", "not-found"]);

function encodingOf(served: GnmiCapabilities | undefined): GnmiEncoding {
  if (served === undefined) return "JSON_IETF";
  const encoding = ENCODINGS.find((candidate) => served.encodings.includes(candidate));
  if (encoding !== undefined) return encoding;
  const offered = served.encodings.length === 0 ? "none" : visible(served.encodings.slice(0, 10).join(", "));
  throw new GnmiFailure(
    "connection",
    `The target offers no encoding this provider reads: it offers ${offered}, and JSON_IETF, JSON or PROTO is needed.`,
  );
}

/** The check, by the client's root read: what it proved, or its failure in the words of an open. */
export async function checkCredential(
  client: GnmiClient,
  options: GnmiConnectionOptions,
  encoding: GnmiEncoding,
  time: StepTime,
): Promise<CredentialProof> {
  try {
    await client.check("with-credential", encoding, time);
    return "accepted";
  } catch (error) {
    if (error instanceof CallFailure && FORM_REFUSED.has(error.category)) return "not proved";
    throw failureOf(error, { endpoint: options.endpoint, phase: "open", waited: time.waited });
  }
}

/** Opens a session over `client`, which the caller closes when this fails. */
export async function openSession(
  client: GnmiClient,
  options: GnmiConnectionOptions,
  ctx: CallContext,
): Promise<GnmiSession> {
  const time = stepTime(ctx, OPEN_STEP_MS);
  let served: GnmiCapabilities | undefined;
  try {
    served = await client.capabilities(time);
  } catch (error) {
    if (!(error instanceof CallFailure && error.category === "unimplemented")) {
      throw failureOf(error, { endpoint: options.endpoint, phase: "open", waited: time.waited });
    }
  }
  const encoding = encodingOf(served);
  const credential = await checkCredential(client, options, encoding, stepTime(ctx, OPEN_STEP_MS));
  return {
    client,
    options,
    ...(served === undefined ? {} : { served }),
    encoding,
    credential,
    getMissing: false,
    rootNodes: 0,
    runs: new Map(),
  };
}
