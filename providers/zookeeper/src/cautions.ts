/** Test Connection's cautions: a connection that works, and what will not be there or may fail. */
import type { CheckCaution } from "@libredb/provider-sdk/calls";
import type { Reader } from "./client";
import type { ConnectionOptions } from "./connection-options";
import { askedState, askRoot } from "./monitoring";

const VERSION_UNKNOWN = "The server did not state its version.";
const NOT_CHECKED = "ZooKeeper does not check a digest password. A wrong one shows only as missing rights.";
const NO_SIGN_IN = "No sign-in was given. Studio has the rights that access lists give to everyone.";
const SUPER_USER = "This sign-in is the super user: no access list holds for it.";
const ROOT_NOT_READ =
  "This sign-in may not read /, so the Keys panel cannot list it. Write the path of a node in the editor.";

function ofVersion(version: string | undefined): readonly CheckCaution[] {
  if (version === undefined) return [{ id: "version-unknown", text: VERSION_UNKNOWN }];
  const [major = 0, minor = 0] = version.split(".").map(Number);
  if (major === 3 && minor >= 8 && minor <= 10) return [];
  const text = `This server is ZooKeeper ${version}. The provider has been tested with 3.8.8, 3.9.7 and 3.10.0.`;
  return [{ id: "version-not-tested", text }];
}

export async function checkCautions(
  reader: Reader,
  { signIn, tls }: ConnectionOptions,
): Promise<readonly CheckCaution[]> {
  const { readable } = await askRoot(reader);
  const isSuper = (await reader.read({ name: "whoami" })).some(({ scheme }) => scheme === "super");
  const { version } = await askedState(reader);
  const cautions: readonly (readonly [holds: boolean, id: string, text: string])[] = [
    [signIn?.mechanism === "digest" && !isSuper, "password-not-checked", NOT_CHECKED],
    [signIn === undefined && tls?.cert === undefined, "no-sign-in", NO_SIGN_IN],
    [isSuper, "super-user", SUPER_USER],
    [!readable, "root-not-read", ROOT_NOT_READ],
  ];
  return [...ofVersion(version), ...cautions.flatMap(([holds, id, text]) => (holds ? [{ id, text }] : []))];
}
