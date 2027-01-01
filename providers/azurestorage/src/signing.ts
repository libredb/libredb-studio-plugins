/**
 * What a sign-in adds to each request, written just before the request is: the date, and the header that proves the
 * sign-in. An account key signs a text made of the request, as Microsoft's documentation on Shared Key defines it, one
 * form for blobs and queues and a shorter one for tables. A request that waited for a socket is signed with the time it
 * leaves at, since the service refuses one that is more than 15 minutes old.
 */
import { createHmac } from "node:crypto";
import type { RequestSigner, SigningInput } from "@libredb/provider-sdk/net";
import type { Service } from "./account-host";

/** What the signer needs of a sign-in: a SAS stands in the address of each request already. */
export type Signing =
  | { readonly method: "key"; readonly key: Buffer }
  | { readonly method: "sas" }
  | { readonly method: "bearer"; readonly token: () => string };

/** The parameters of a query by name, decoded, each on a line of its own. */
function canonicalQuery(query: string): string {
  if (query === "") return "";
  return query
    .split("&")
    .map((pair) => {
      const at = pair.indexOf("=");
      return [decodeURIComponent(pair.slice(0, at)).toLowerCase(), decodeURIComponent(pair.slice(at + 1))] as const;
    })
    .sort(([one], [other]) => (one < other ? -1 : 1))
    .map(([name, value]) => `\n${name}:${value}`)
    .join("");
}

/** The text an account key signs for a request that leaves at `date`. */
export function textToSign(service: Service, account: string, input: SigningInput, date: string): string {
  const { method, path, query, headers } = input;
  const resource = `/${account}${path}`;
  // The form for tables has the value of `comp` too, which no request for a table holds.
  if (service === "table") return [method, "", "", date, resource].join("\n");
  const named = { ...headers, "x-ms-date": date };
  const microsoft = Object.entries(named)
    .filter(([name]) => name.startsWith("x-ms-"))
    .sort(([one], [other]) => (one < other ? -1 : 1))
    .map(([name, value]) => `${name}:${value}`);
  return [
    method,
    "", // Content-Encoding
    "", // Content-Language
    "", // Content-Length
    "", // Content-MD5
    "", // Content-Type
    "", // Date, which x-ms-date stands for
    "", // If-Modified-Since
    headers["if-match"] ?? "",
    "", // If-None-Match
    "", // If-Unmodified-Since
    "", // Range, which x-ms-range stands for
    ...microsoft,
    `${resource}${canonicalQuery(query)}`,
  ].join("\n");
}

/** The signer of the requests to one service of `account`. */
export function createSigner(
  service: Service,
  account: string,
  signing: Signing,
  { clock = Date.now }: { readonly clock?: () => number } = {},
): RequestSigner {
  return {
    headerNames: ["authorization", "x-ms-date"],
    sign(input) {
      const date = new Date(clock()).toUTCString();
      const dated = { "x-ms-date": date };
      switch (signing.method) {
        case "sas":
          return dated;
        case "bearer":
          return { ...dated, authorization: `Bearer ${signing.token()}` };
        case "key": {
          const mac = createHmac("sha256", signing.key).update(textToSign(service, account, input, date), "utf8");
          return { ...dated, authorization: `SharedKey ${account}:${mac.digest("base64")}` };
        }
      }
    },
  };
}
