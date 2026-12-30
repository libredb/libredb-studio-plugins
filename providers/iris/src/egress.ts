/**
 * The call's socket egress service, which every socket of the package dials through: the transports take their lookup
 * from it, and an open without the service is refused before any transport is built. A refusal of the service is
 * Studio's own answer and reaches the caller as the very object (`toThrown` passes it on).
 */
import type { SocketEgress } from "@libredb/provider-sdk/calls";
import { configError } from "./errors";

export const NO_EGRESS_SERVICE =
  "This call carries no socket egress service, so the InterSystems IRIS provider dials nothing: Studio's host passes the service on every call.";

export function requireEgress(service: SocketEgress | undefined): SocketEgress {
  if (service === undefined) throw configError(NO_EGRESS_SERVICE);
  return service;
}
