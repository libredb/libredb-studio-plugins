/** Test Connection's cautions: a connection that works, and what will not be there or may fail. */
import type { CheckCaution } from "@libredb/provider-sdk/calls";
import type { Reader } from "./client";
import { LdapError } from "./errors";
import { EVERY_ENTRY } from "./filter";
import { hidesFigures } from "./monitoring";
import { isLoopbackHost } from "./plaintext";
import { CODES, quoted } from "./refusals";
import type { Root } from "./root";
import { readFew } from "./search";

const NOT_VERIFIED =
  "The server's certificate is not checked in this SSL mode, so another server could answer in its place.";
const IN_THE_CLEAR = "The password crosses the network in clear text.";
const ANONYMOUS = "The server shows an anonymous reader what it shows everybody, often its own description alone.";
const NO_PAGES = "This server states no paging, so a long answer may end at its limit.";
const NO_CONTEXT = "The server names no naming context to this sign-in, and no Base DN is set.";
const BASE_NOT_FOUND = "The Base DN was not found, or this sign-in may not read it.";
const NO_FIGURES = "This sign-in may not read cn=Monitor, so the overview has few figures.";
const NOBODY = "The server took the sign-in and knows it as nobody, so it may show what it shows everybody.";

/** Whether the server answers with the entry of the connection's Base DN. */
async function findsBase(reader: Reader, base: string): Promise<boolean> {
  try {
    const search = { base, scope: "base", filter: EVERY_ENTRY.bytes, attributes: ["1.1"] } as const;
    return (await readFew(reader, search)).entries.length > 0;
  } catch (error) {
    if (error instanceof LdapError && error.facts.code !== undefined) return false;
    throw error;
  }
}

/** What the server calls this sign-in, or undefined where it does not say: a server need not know the question. */
async function nameOf(reader: Reader): Promise<string | undefined> {
  const { connection, value } = await reader.take((taken) => taken.whoAmI(reader.wait()));
  reader.giveBack(connection);
  return value.code === CODES.success ? (value.value ?? "").trim() : undefined;
}

export async function checkCautions(reader: Reader, root: Root): Promise<readonly CheckCaution[]> {
  const { options } = reader;
  const { signIn, tls, baseDn, display } = options;
  // Written as in an address, so an IPv6 host stands in its brackets.
  const host = display.slice(0, display.lastIndexOf(":"));
  const found = baseDn === undefined || (await findsBase(reader, baseDn));
  const name = signIn.kind === "anonymous" ? undefined : await nameOf(reader);
  const hidden = await hidesFigures(reader, root);
  const known = name === undefined || name === "" ? "" : quoted(name, options, 256);
  const cautions: readonly (readonly [holds: boolean, id: string, text: string])[] = [
    [!found, "base-not-found", BASE_NOT_FOUND],
    [baseDn === undefined && root.contexts.length === 0, "no-naming-context", NO_CONTEXT],
    [signIn.kind === "anonymous", "anonymous", ANONYMOUS],
    [name === "", "known-as-nobody", NOBODY],
    // Nobody wrote this name: the server made it of the certificate.
    [signIn.kind === "certificate" && known !== "", "known-as", `The server knows this certificate as ${known}.`],
    [tls?.rejectUnauthorized === false, "certificate-not-verified", NOT_VERIFIED],
    [signIn.kind === "simple" && tls === null && !isLoopbackHost(host), "password-in-the-clear", IN_THE_CLEAR],
    [root.pages === false, "no-paging", NO_PAGES],
    [hidden, "figures-not-read", NO_FIGURES],
  ];
  return cautions.flatMap(([holds, id, text]) => (holds ? [{ id, text }] : []));
}
