/**
 * ChirpStack's whole vendored API, the writes and the keys the package's own descriptor leaves out included. The tests'
 * server answers with it and the live check seeds a real server with it; nothing under src/ can reach it.
 */
import path from "node:path";
import type { MethodDefinition } from "@grpc/grpc-js";
import { loadSync } from "@grpc/proto-loader";

const PROTOS = path.resolve(import.meta.dir, "../../src/proto");
const FILES = ["tenant", "application", "device_profile", "device", "gateway", "multicast_group", "internal"];

export type ApiMethod = MethodDefinition<object, object>;

/** Every service by its bare name, each a table of its methods. */
export const API: ReadonlyMap<string, Readonly<Record<string, ApiMethod>>> = new Map(
  Object.entries(
    loadSync(
      FILES.map((file) => `api/${file}.proto`),
      { includeDirs: [PROTOS], keepCase: true, longs: String, enums: String, defaults: true, oneofs: true },
    ),
  ).flatMap(([name, definition]) =>
    "format" in definition
      ? []
      : [[name.replace(/^api\./, ""), definition as unknown as Readonly<Record<string, ApiMethod>>]],
  ),
);

/** The method `<Service>.<Method>` names. */
export function apiMethod(name: string): ApiMethod {
  const [service = "", method = ""] = name.split(".");
  const found = API.get(service)?.[method];
  if (found === undefined) throw new Error(`ChirpStack's vendored API has no ${name}`);
  return found;
}
