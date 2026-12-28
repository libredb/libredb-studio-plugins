/**
 * What one open holds, the time each call gets, and how a call's failure leaves the package. No module here loads the
 * driver: the client is a type to all of them, and only `provider.ts` reaches the module that makes one.
 */
import type { CallContext } from "@libredb/provider-sdk/calls";
import type { GnmiConnectionOptions } from "./connection-options";
import { CallFailure, type FailureContext, failureOf } from "./error-table";
import type { CallTime, GnmiClient, GnmiEncoding } from "./grpc-client";
import { askedText, type Path } from "./paths";

/** What the check of an open proved about the user name and password. */
export type CredentialProof = "accepted" | "not proved";

export interface GnmiSession {
  readonly client: GnmiClient;
  readonly options: GnmiConnectionOptions;
  /** What Capabilities said; absent on a target that does not serve it. */
  readonly served?: { readonly version: string; readonly encodings: readonly string[]; readonly models: number };
  readonly encoding: GnmiEncoding;
  readonly credential: CredentialProof;
  /** Set once the target answered that it serves no Get, so a later level does not ask again. */
  getMissing: boolean;
  /** How the last level was read; absent before the first. */
  levelWay?: "Get" | "Subscribe ONCE";
  /** How many top-level nodes the last listing found. */
  rootNodes: number;
  /** The runs `console.cancel` reaches, by run id. */
  readonly runs: Map<string, AbortController>;
}

/** One step's time: its own cap, or what the call has left when that is less. */
export interface StepTime extends CallTime {
  readonly waited: number;
}

export function stepTime(ctx: Pick<CallContext, "deadline" | "signal">, cap: number): StepTime {
  const waited = Math.max(0, Math.min(cap, ctx.deadline - Date.now()));
  return { deadline: Date.now() + waited, signal: ctx.signal, waited };
}

/** The failure of reading `paths`, in the package's words. */
export function readFailure(
  error: unknown,
  session: Pick<GnmiSession, "options">,
  paths: readonly Path[],
  time: StepTime,
): unknown {
  const context: FailureContext = {
    endpoint: session.options.endpoint,
    phase: "read",
    asked: askedText(paths),
    waited: time.waited,
  };
  return failureOf(error, context);
}

/**
 * The failures of a Get that say the target does not serve it in the form asked, so the same node is read with
 * Subscribe ONCE. Every other failure is raised.
 */
const GET_NOT_SERVED: ReadonlySet<string> = new Set(["unimplemented", "invalid-argument", "not-found"]);

/** Whether `error` sends a read from Get to Subscribe ONCE; UNIMPLEMENTED does for the rest of the session. */
export function takesOnce(error: unknown, session: GnmiSession): boolean {
  if (!(error instanceof CallFailure && GET_NOT_SERVED.has(error.category))) return false;
  if (error.category === "unimplemented") session.getMissing = true;
  return true;
}

/** Why an empty answer proves nothing: a target may leave out what it will not show, and does not say so. */
export const MAY_BE_HIDDEN =
  "The target answered nothing here. The path may hold no data, may be hidden from this account, or may need a Path origin.";
