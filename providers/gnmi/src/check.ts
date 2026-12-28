/**
 * The cautions of a user's Test Connection: what a connection that works still leaves open.
 *
 * Whether the target asks for a credential at all is learnt by the open's own check sent once more with no metadata,
 * so with no user name and no password. That request goes out here only and never at an ordinary open.
 */
import type { CallContext, CheckCaution } from "@libredb/provider-sdk/calls";
import { HEALTH_MS } from "./constants";
import { CallFailure } from "./error-table";
import { type GnmiSession, stepTime } from "./session";

const CAUTIONS = {
  unverifiedTls:
    "The device's certificate is not checked in this SSL mode, so someone on the path could answer in its place and read the password and everything the device sends. Choose verify-ca or verify-full where you have its CA.",
  plaintext: "This connection has no TLS: the password and everything the device answers cross the network readable.",
  notProved:
    "The target answers, but it refused the form of the read that proves a credential, so this test does not show that the user name and password are right.",
  notRequired:
    "The target answers the same read without a user name and password, so this test does not show that they are right.",
  notTold:
    "Whether the target asks for a user name and password was not learnt: it did not finish answering that question.",
} as const;

/** Whether the target answers a read that carries no credential; undefined when it did not say. */
async function answersAnyone(session: GnmiSession, ctx: CallContext): Promise<boolean | undefined> {
  try {
    await session.client.check("without-credential", session.encoding, stepTime(ctx, HEALTH_MS));
    return true;
  } catch (error) {
    if (!(error instanceof CallFailure)) throw error;
    return error.category === "unauthenticated" || error.category === "permission-denied" ? false : undefined;
  }
}

export async function connectionCautions(session: GnmiSession, ctx: CallContext): Promise<CheckCaution[]> {
  const { tls, plaintextByConsent, metadata } = session.options;
  const cautions: CheckCaution[] = [];
  if (tls !== undefined && !tls.verify) cautions.push({ id: "unverified-tls", text: CAUTIONS.unverifiedTls });
  if (plaintextByConsent) cautions.push({ id: "plaintext", text: CAUTIONS.plaintext });
  if (metadata["username"] === undefined) return cautions;
  if (session.credential === "not proved") {
    cautions.push({ id: "credential-not-proved", text: CAUTIONS.notProved });
    return cautions;
  }
  const anyone = await answersAnyone(session, ctx);
  if (anyone === true) cautions.push({ id: "credential-not-required", text: CAUTIONS.notRequired });
  if (anyone === undefined) cautions.push({ id: "credential-question-open", text: CAUTIONS.notTold });
  return cautions;
}
