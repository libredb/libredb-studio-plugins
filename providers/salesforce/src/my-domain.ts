/**
 * The one host a connection's requests go to: the My Domain of an org. The user types it, or pastes any address of the
 * org out of the browser. The consumer secret goes there, so nothing else is taken for one: no name of a login page
 * that every org shares, and no name Salesforce's own page on My Domain URLs does not list.
 */
import { configError } from "./errors";

/** The manifest states the same pattern, for the line under the field. It reads a trimmed text in lower case. */
export const MY_DOMAIN =
  /^(?:https:\/\/)?(?!(?:login|test|www)\.)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.(?:sandbox|develop|demo|free|patch|scratch|trailblaze))?)\.(?:my\.salesforce\.com|lightning\.force\.com|my\.salesforce-setup\.com)\.?(?::443)?(?:[/?#].{0,2000})?$/;

const NOT_ONE =
  "Enter the My Domain of your org, such as mycompany.my.salesforce.com. login.salesforce.com and test.salesforce.com take no sign-in of this kind. Nothing was sent.";

export function readMyDomain(typed: string): string {
  const name = MY_DOMAIN.exec(typed.trim().toLowerCase())?.[1];
  if (name === undefined) throw configError(NOT_ONE);
  return `${name}.my.salesforce.com`;
}
