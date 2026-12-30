/**
 * The connection's fields as the client uses them. Everything a connection is refused for is refused here, before a
 * transport exists, and no refusal repeats a credential.
 *
 * TLS is no choice: an org answers over HTTPS under a name Salesforce holds, so its certificate is always checked
 * against that name with the runtime's own authorities.
 */
import type { ConnectionFieldValues } from "@libredb/provider-sdk/calls";
import type { HttpOrigin, TlsMaterial } from "@libredb/provider-sdk/net";
import { configError } from "./errors";
import { readMyDomain } from "./my-domain";
import { secretForms } from "./server-text";

export interface ConnectionOptions {
  readonly origin: HttpOrigin;
  readonly tls: TlsMaterial | null;
  readonly consumerKey: string;
  readonly consumerSecret: string;
  /** Every form of the key and the secret a server's text is searched for before it is quoted. */
  readonly secretForms: readonly string[];
}

/** Visible ASCII without the colon that ends a user name in Basic. */
const KEY = /^[\x21-\x39\x3b-\x7e]{1,512}$/;
const SECRET = /^[\x21-\x7e]{1,512}$/;

const KEY_MISSING =
  "Enter Consumer Key: the external client app shows it under Settings, OAuth Settings. Nothing was sent.";
const KEY_FORM = "Consumer Key must be 1 to 512 printable ASCII characters without spaces or colons. Nothing was sent.";
const SECRET_MISSING =
  "Enter Consumer Secret: the external client app shows it beside the Consumer Key. Nothing was sent.";
const SECRET_FORM = "Consumer Secret must be 1 to 512 printable ASCII characters without spaces. Nothing was sent.";

/** A field's text, which has to be there and to have the form. */
function formed(value: unknown, form: RegExp, missing: string, wrong: string): string {
  if (typeof value !== "string" || value === "") throw configError(missing);
  if (!form.test(value)) throw configError(wrong);
  return value;
}

export function readConnectionOptions(connection: ConnectionFieldValues): ConnectionOptions {
  const host = readMyDomain(typeof connection.host === "string" ? connection.host : "");
  const consumerKey = formed(connection.user, KEY, KEY_MISSING, KEY_FORM);
  const consumerSecret = formed(connection.password, SECRET, SECRET_MISSING, SECRET_FORM);
  return {
    origin: { scheme: "https", host, port: 443 },
    tls: { rejectUnauthorized: true, identity: host },
    consumerKey,
    consumerSecret,
    secretForms: secretForms([consumerKey, consumerSecret, `${consumerKey}:${consumerSecret}`]),
  };
}
