/**
 * The namespace and the database a token names. The server verifies a token; here it is only read, so that the tree and
 * the dialog's own fields agree with where the server will run its statements.
 */

export interface TokenScope {
  readonly namespace?: string;
  readonly database?: string;
}

/** Three parts of base64url, as a signed token has. */
const JWT = /^[A-Za-z0-9_-]+\.([A-Za-z0-9_-]+)\.[A-Za-z0-9_-]*$/;

function claimsOf(token: string): unknown {
  const [, claims] = JWT.exec(token) ?? [];
  if (claims === undefined) return undefined;
  try {
    return JSON.parse(Buffer.from(claims, "base64url").toString("utf8"));
  } catch {
    // A token of another make is the server's to read.
    return undefined;
  }
}

export function tokenScope(token: string): TokenScope {
  const claims = claimsOf(token);
  if (typeof claims !== "object" || claims === null) return {};
  const { NS: namespace, DB: database } = claims as { readonly NS?: unknown; readonly DB?: unknown };
  if (typeof namespace !== "string" || namespace === "") return {};
  return typeof database === "string" && database !== "" ? { namespace, database } : { namespace };
}
