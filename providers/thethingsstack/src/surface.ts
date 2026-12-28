/** What one call of the provider reads through: the session's client and key, and the bounds of its next request. */
import type { AuthInfo } from "./auth-info";
import type { Client, RequestBounds } from "./client";

export interface Surface {
  readonly client: Client;
  readonly key: AuthInfo;
  /** The bounds of a request that starts now. */
  bounds(): RequestBounds;
}
