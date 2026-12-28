/**
 * The read request, the text of the editor: one JSON object whose `read` member names what is read, with the ids it is
 * read by and, for a list, an order. Which rows of it are shown is Studio's page, so there is no member for one, and
 * none for a path or a field mask, which the package alone decides (routes.ts).
 *
 * A text this module does not take is refused before anything is sent. The refusal lists what the read takes and never
 * repeats what was typed.
 */
import { repeatsAKey } from "@libredb/provider-sdk/values";
import { type ThethingsstackError, refusedBeforeSend } from "./errors";
import { IDENTIFIER_FORM, readIdentifier } from "./identifiers";
import { isListOrder, THETHINGSSTACK_ROUTES } from "./routes";

export type ReadRequest =
  | { readonly read: "applications" | "gateways"; readonly order: string }
  | { readonly read: "devices"; readonly application: string; readonly order: string }
  | { readonly read: "device" | "uplinks"; readonly application: string; readonly device: string }
  | { readonly read: "gateway"; readonly gateway: string };

/** The members each read takes beside `read`. */
const MEMBERS: Readonly<Record<ReadRequest["read"], readonly string[]>> = {
  applications: ["order"],
  devices: ["application", "order"],
  device: ["application", "device"],
  uplinks: ["application", "device"],
  gateways: ["order"],
  gateway: ["gateway"],
};
const READS = Object.keys(MEMBERS).join(", ");

const NOT_AN_OBJECT =
  'A read request is one JSON object, such as {"read": "devices", "application": "app1"} or {"read": "gateways"}.';
const REPEATED = "A member of this read request is written twice. Write it once.";
const UNKNOWN_READ = `A read request's "read" must be one of ${READS}.`;

function parsedObject(text: string): Readonly<Record<string, unknown>> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw refusedBeforeSend(NOT_AN_OBJECT);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw refusedBeforeSend(NOT_AN_OBJECT);
  if (repeatsAKey(text)) throw refusedBeforeSend(REPEATED);
  return parsed as Record<string, unknown>;
}

function isRead(value: unknown): value is ReadRequest["read"] {
  return typeof value === "string" && Object.hasOwn(MEMBERS, value);
}

/** The members a read takes, as a sentence lists them. */
function takes(read: ReadRequest["read"]): ThethingsstackError {
  const members = ["read", ...MEMBERS[read]];
  return refusedBeforeSend(`"${read}" takes ${members.slice(0, -1).join(", ")} and ${members.at(-1)} only.`);
}

export function readRequest(text: string): ReadRequest {
  const request = parsedObject(text);
  const { read } = request;
  if (!isRead(read)) throw refusedBeforeSend(UNKNOWN_READ);
  if (Object.keys(request).some((name) => name !== "read" && !MEMBERS[read].includes(name))) throw takes(read);

  const id = (member: "application" | "device" | "gateway"): string => {
    const value = request[member];
    const known = typeof value === "string" ? readIdentifier(value) : undefined;
    if (known === undefined) throw refusedBeforeSend(`"${member}" must be an id: ${IDENTIFIER_FORM}.`);
    return known;
  };
  const order = (list: "applications" | "devices" | "gateways"): string => {
    const orders = THETHINGSSTACK_ROUTES[list].orders as readonly string[];
    const value = request.order ?? orders[0];
    if (typeof value === "string" && isListOrder(list, value)) return value;
    throw refusedBeforeSend(`"order" must be one of ${orders.join(", ")}, with a leading - for the reverse.`);
  };
  switch (read) {
    case "applications":
    case "gateways":
      return { read, order: order(read) };
    case "devices":
      return { read, application: id("application"), order: order(read) };
    case "device":
    case "uplinks":
      return { read, application: id("application"), device: id("device") };
    case "gateway":
      return { read, gateway: id("gateway") };
  }
}
