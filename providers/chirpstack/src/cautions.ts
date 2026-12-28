/**
 * The cautions of a key that reaches further than one tenant needs. ChirpStack does not say whether a key is read-only,
 * so no caution can; the connection dialog asks for a read-only one.
 */

/** The `typ` claim of a ChirpStack token: `key` for an API key, `user` for a login. Undefined for any other text. */
function tokenType(key: string): unknown {
  const [, claims = ""] = key.split(".");
  try {
    return (JSON.parse(Buffer.from(claims, "base64url").toString("utf8")) as { readonly typ?: unknown } | null)?.typ;
  } catch {
    // Not a token: the server has answered the key already, and only its type is asked here.
    return undefined;
  }
}

/** The declared cautions of `key`; `admin` is whether the server let it list tenants, which it lets every login too. */
export function cautionsOf(key: string, admin: boolean): { readonly id: "admin-key" | "session-token" }[] {
  if (tokenType(key) === "user") return [{ id: "session-token" }];
  return admin ? [{ id: "admin-key" }] : [];
}
