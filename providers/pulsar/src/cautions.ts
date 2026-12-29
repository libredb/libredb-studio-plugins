/** Test Connection's cautions: a connection that works, and what will not be there or may be refused. */
import type { CheckCaution } from "@libredb/provider-sdk/calls";
import type { Reader } from "./client";
import type { ConnectionOptions } from "./connection-options";
import { isMissing, isPermissionRefusal } from "./errors";
import type { QuietRequest } from "./requests";

const TESTED = /^(?:4\.0|4\.2|5\.0)\./;

const TEXTS = {
  "no-sign-in-asked":
    "The server took this connection without a sign-in, so others who reach it may read and change it too.",
  "tenants-not-listed":
    "This user may not list the tenants, so the tree stays empty. Fill in Tenant, and Namespace where the user has rights in one alone.",
  "namespaces-not-listed": "This user may not list the namespaces of the tenant. Fill in Namespace.",
  "topics-not-listed": "This user may not list the topics of the namespace. Name the topic in the request.",
  "namespace-missing": "The namespace or its tenant does not exist.",
} as const;

const SETTINGS =
  "This user may not read the settings of topics, which a tenant administrator may, so each read of messages needs mayOpen in the request.";
const SETTINGS_READ_ONLY =
  "This user may not read the settings of topics, which a tenant administrator may, so this read-only connection reads no messages.";

const caution = (id: keyof typeof TEXTS): CheckCaution => ({ id, text: TEXTS[id] });

export interface CheckedConnection {
  readonly options: ConnectionOptions;
  readonly version: string | undefined;
  readonly readOnly: boolean;
}

/** What the tree will lack, by the one list it begins with. */
async function treeCautions(
  reader: Reader,
  { tenant, namespace }: ConnectionOptions,
): Promise<readonly CheckCaution[]> {
  const [request, refused]: readonly [QuietRequest, keyof typeof TEXTS] =
    tenant === undefined
      ? [{ name: "tenants" }, "tenants-not-listed"]
      : namespace === undefined
        ? [{ name: "namespaces", tenant }, "namespaces-not-listed"]
        : [{ name: "topics", tenant, namespace }, "topics-not-listed"];
  try {
    await reader.read(request);
    return [];
  } catch (error) {
    if (isPermissionRefusal(error)) return [caution(refused)];
    if (isMissing(error, "namespace")) return [caution("namespace-missing")];
    throw error;
  }
}

/** Whether the user may read what a read of messages asks for first. A namespace has to be named to know. */
async function settingsCautions(
  reader: Reader,
  { options: { tenant, namespace }, readOnly }: CheckedConnection,
): Promise<readonly CheckCaution[]> {
  if (tenant === undefined || namespace === undefined) return [];
  try {
    await reader.read({ name: "subscription-expiry", tenant, namespace });
    return [];
  } catch (error) {
    if (isPermissionRefusal(error)) {
      return [{ id: "settings-not-read", text: readOnly ? SETTINGS_READ_ONLY : SETTINGS }];
    }
    // The list of topics tells of a namespace that is not there.
    if (isMissing(error, "namespace")) return [];
    throw error;
  }
}

export async function checkCautions(reader: Reader, connection: CheckedConnection): Promise<readonly CheckCaution[]> {
  const { options, version } = connection;
  const [tree, settings] = await Promise.all([treeCautions(reader, options), settingsCautions(reader, connection)]);
  return [
    ...(version === undefined || TESTED.test(version)
      ? []
      : [
          {
            id: "version-not-tested",
            text: `This server is Pulsar ${version}. The provider has been tested with 4.0.15, 4.2.6 and 5.0.2.`,
          },
        ]),
    ...(options.signsIn ? [] : [caution("no-sign-in-asked")]),
    ...tree,
    ...settings,
  ];
}
