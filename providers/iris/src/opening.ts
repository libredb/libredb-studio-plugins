/** What an open asks: the root of the API, which names the server's version, the API's own and the namespaces. */
import { isObject, jsonOf } from "./answer";
import { IrisError, notIris } from "./errors";
import { NAMESPACE_REFUSED } from "./refusals";

export interface ServerFacts {
  /** The release as `2026.3`, or a word for one that is not written as InterSystems IRIS writes its own. */
  readonly version: string;
}

/** The lowest version of the API whose query route this package knows. */
export const API_VERSION = 6;

const CACHE =
  "InterSystems Caché is not supported: this package needs InterSystems IRIS 2023.1 or later. Nothing was run.";
const NO_DATABASE = "The account may use this API and has no right on a database, so there is nothing it can read.";

const RELEASE = /\b(\d{4}\.\d{1,2})(?:\.\d+)*\b/;

export function factsOf(text: string, namespace: string): ServerFacts {
  const body = jsonOf(text);
  const content = isObject(body) && isObject(body.result) ? body.result.content : undefined;
  if (!isObject(content)) throw notIris();
  const { api, version, namespaces } = content;
  if (typeof api !== "number" || !Number.isInteger(api) || typeof version !== "string" || !Array.isArray(namespaces)) {
    throw notIris();
  }
  if (version.startsWith("Cache")) throw new IrisError("config", CACHE);
  if (api < API_VERSION) {
    throw new IrisError(
      "config",
      `This server has version ${api} of the API; the package needs ${API_VERSION}, which InterSystems IRIS has since 2023.1. Nothing was run.`,
    );
  }
  if (namespaces.length === 0) throw new IrisError("permission", NO_DATABASE);
  if (!namespaces.includes(namespace)) throw new IrisError("config", NAMESPACE_REFUSED);
  return { version: RELEASE.exec(version)?.[1] ?? "of an unknown version" };
}
