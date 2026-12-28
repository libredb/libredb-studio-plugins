/**
 * The tree's paths, built and read here alone. An application is `["app1"]` and its device `["app1", "otaa-1"]`; the
 * gateways, which belong to no application, stand in one container of the package's own, `["Gateways", "gw1"]`.
 */
import { refusedBeforeSend } from "./errors";
import { readIdentifier } from "./identifiers";

/** The gateways' container. Its capital keeps it apart from every application id, which is lower case. */
export const GATEWAYS_CONTAINER = "Gateways";

export type ContainerPath = { readonly kind: "device"; readonly application: string } | { readonly kind: "gateway" };

export type ObjectPath =
  | { readonly kind: "device"; readonly application: string; readonly device: string }
  | { readonly kind: "gateway"; readonly gateway: string };

/** An id exactly as the tree writes one; a path comes back from the tree as it was answered. */
function isIdentifier(segment: string | undefined): segment is string {
  return segment !== undefined && readIdentifier(segment) === segment;
}

/** The container a path names, with the kind of object it holds. */
export function readContainerPath(path: readonly string[]): ContainerPath {
  const [first, ...rest] = path;
  if (rest.length === 0) {
    if (first === GATEWAYS_CONTAINER) return { kind: "gateway" };
    if (isIdentifier(first)) return { kind: "device", application: first };
  }
  throw refusedBeforeSend("This path names no application and not the Gateways container.");
}

/** The object a path names. */
export function readObjectPath(path: readonly string[]): ObjectPath {
  const [first, second, ...rest] = path;
  if (rest.length === 0 && isIdentifier(second)) {
    if (first === GATEWAYS_CONTAINER) return { kind: "gateway", gateway: second };
    if (isIdentifier(first)) return { kind: "device", application: first, device: second };
  }
  throw refusedBeforeSend("This path names no end device and no gateway.");
}
