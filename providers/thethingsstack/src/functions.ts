/**
 * The requests Studio writes for an object of the tree. A click opens the object's source; a device's row offers its
 * uplinks beside it, which no source holds. Studio offers the other two, a read of the object and a generated query,
 * for tables alone, and a dialect states them all the same.
 */
import { readObjectPath } from "./paths";

function written(read: "device" | "uplinks", path: readonly string[]): string {
  const object = readObjectPath(path);
  // An id holds letters, digits and hyphens alone, so it stands in the JSON text as it is.
  return object.kind === "gateway"
    ? `{"read": "gateway", "gateway": "${object.gateway}"}`
    : `{"read": "${read}", "application": "${object.application}", "device": "${object.device}"}`;
}

export function thethingsstackTableRequest(path: readonly string[]): string {
  return written("device", path);
}

export function thethingsstackSelectRequest(path: readonly string[]): string {
  return written("uplinks", path);
}

/** The request of a row's action, called with an action the manifest states for the object's kind. */
export function thethingsstackRowActionRequest(path: readonly string[], actionId: string): string {
  if (actionId !== "uplinks" || readObjectPath(path).kind !== "device") {
    throw new Error("The Things Stack's tree has no such action for this object.");
  }
  return written("uplinks", path);
}

/** The package's function table, by engine id and by the name the manifest states. */
export const THETHINGSSTACK_FUNCTIONS = Object.freeze({
  thethingsstack: Object.freeze({
    thethingsstackTableRequest,
    thethingsstackSelectRequest,
    thethingsstackRowActionRequest,
  }),
});
