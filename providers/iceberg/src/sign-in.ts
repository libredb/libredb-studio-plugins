/**
 * The access token of a connection that signs in with client credentials, as RFC 6749 describes it: one form, sent to
 * the address the connection names, over a transport of its own, so the client secret is in no request to the catalog
 * and no token is in a request to the token's server.
 */
import type { SocketEgress } from "@libredb/provider-sdk/calls";
import { createByteTransport } from "@libredb/provider-sdk/net";
import { memberOf, sizeOf } from "./answer";
import type { ClientCredentials } from "./connection-options";
import { IcebergError } from "./errors";
import { createRefreshing, type Renewed } from "./refresh";
import { quotedText } from "./refusals";
import { signInOnce } from "./refused-sign-ins";
import { secretForms } from "./server-text";
import { TRANSPORT_FAILURES, TransportFailure } from "./transport-failures";
import { transportRefusal } from "./transport-refusals";

const MAX_ANSWER_BYTES = 65_536;
/** How long a token of an answer that does not say so is taken for good. */
const DEFAULT_SECONDS = 300;
/** How long before its end a token is no longer sent, or half of its life where that is shorter. */
const EARLY_MS = 60_000;
/** What a header takes of a token behind "Bearer ". */
const TOKEN = /^[\x21-\x7e]{1,8000}$/;

const WRONG_SECRET = "The client ID or the client secret is wrong.";
const WRONG_SCOPE =
  "The scope is refused. Apache Polaris needs PRINCIPAL_ROLE:ALL, or the name of a role as PRINCIPAL_ROLE:name.";
const NO_TOKEN_HERE = "No token is given at this address. Check Host, Port and Path prefix, or set Token URL.";
const NO_TOKEN_AT_URL = "No token is given at this address. Check Token URL.";
const BUSY = "The server that gives the tokens takes no request at this moment. Run it again later.";
const LOOK_AT_URL = "Check Token URL and the network path.";
const LOOK_AT_ITS_TLS =
  "Check Token URL. Its certificate has to come from an authority this machine trusts, and Studio has no certificate of its own for it.";
const LOOK_AT_TLS = "Check Port, and the mode and the certificates under SSL / TLS.";
const LOOK_AT_HOST = "Check Host, Port and the network path.";

export interface Tokens {
  get(signal: AbortSignal): Promise<string>;
  /** Lets go of a token the catalog refused. */
  refused(token: string): void;
  /** Every form of the tokens given so far that may still be taken. */
  forms(): readonly string[];
  close(): void;
}

function tokenIn(body: unknown): { readonly token: string; readonly livesMs: number } | undefined {
  const token = memberOf(body, "access_token");
  const type = memberOf(body, "token_type") ?? "bearer";
  // Some servers write the number as a text.
  const seconds = Number(memberOf(body, "expires_in") ?? DEFAULT_SECONDS);
  if (typeof token !== "string" || !TOKEN.test(token)) return undefined;
  if (typeof type !== "string" || type.toLowerCase() !== "bearer" || !(seconds > 0)) return undefined;
  return { token, livesMs: seconds * 1_000 };
}

/** The JSON of `text`, or undefined where it is none. */
function jsonOf(text: string): unknown {
  if (sizeOf(text).over !== undefined) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** What an answer that gives no token becomes. */
function refusalOf(status: number, body: unknown, forms: readonly string[], isElsewhere: boolean): IcebergError {
  const error = memberOf(body, "error");
  const said = memberOf(body, "error_description") ?? error;
  if (status === 401 || error === "invalid_client" || error === "unauthorized_client") {
    return new IcebergError("authentication", WRONG_SECRET, { isWrongSecret: true });
  }
  if (error === "invalid_scope") return new IcebergError("authentication", WRONG_SCOPE);
  if (status === 429 || (status >= 500 && status !== 501)) return new IcebergError("database", BUSY);
  if (typeof said !== "string" || said.trim() === "" || [404, 405, 501].includes(status)) {
    return new IcebergError("connection", isElsewhere ? NO_TOKEN_AT_URL : NO_TOKEN_HERE);
  }
  return new IcebergError("authentication", `The sign-in was refused: ${quotedText(said, forms)}`);
}

export function createTokens(signIn: ClientCredentials, egress: SocketEgress): Tokens {
  const { endpoint, path, clientId, clientSecret, scope } = signIn;
  const transport = createByteTransport({
    origin: endpoint.origin,
    tls: endpoint.tls,
    authority: endpoint.authority,
    maxSockets: 1,
    headers: { "user-agent": "LibreDB-Studio", accept: "application/json" },
    writeMethods: ["POST"],
    lookup: (host) => egress.lookup(host),
    failures: TRANSPORT_FAILURES,
  });
  const form = new URLSearchParams({
    grant_type: "client_credentials",
    client_id: clientId,
    client_secret: clientSecret,
    ...(scope === undefined ? {} : { scope }),
  });
  const body = { bytes: Buffer.from(form.toString(), "utf8"), contentType: "application/x-www-form-urlencoded" };
  const forms = secretForms([clientSecret]);
  let given: readonly { readonly token: string; readonly until: number }[] = [];

  async function ask(signal: AbortSignal): Promise<Renewed> {
    try {
      const { status, bytes } = await transport.request({
        method: "POST",
        target: { path, query: "" },
        body,
        signal,
        maxResponseBytes: MAX_ANSWER_BYTES,
      });
      const answer = jsonOf(bytes.toString("utf8"));
      const fresh = status === 200 ? tokenIn(answer) : undefined;
      if (fresh === undefined) throw refusalOf(status, answer, forms, signIn.isElsewhere);
      const now = Date.now();
      given = [...given.filter(({ until }) => until > now), { token: fresh.token, until: now + fresh.livesMs }];
      return { token: fresh.token, renewAt: now + Math.max(fresh.livesMs - EARLY_MS, fresh.livesMs / 2) };
    } catch (error) {
      if (!(error instanceof TransportFailure)) throw error;
      const failure = transportRefusal(error, {
        forms,
        hasCertificate: endpoint.tls === null ? undefined : endpoint.tls.cert !== undefined,
        lookAt: signIn.isElsewhere ? LOOK_AT_URL : LOOK_AT_HOST,
        lookAtTls: signIn.isElsewhere ? LOOK_AT_ITS_TLS : LOOK_AT_TLS,
      });
      throw new IcebergError(failure.kind, `No token was given. ${failure.message}`, failure.facts);
    }
  }

  const tokens = createRefreshing((signal) => signInOnce(signIn, signal, () => ask(signal)));
  return {
    get: (signal) => tokens.get(signal),
    refused: (token) => tokens.drop(token),
    forms: () => secretForms(given.map(({ token }) => token)),
    close() {
      tokens.close();
      transport.close();
    },
  };
}
