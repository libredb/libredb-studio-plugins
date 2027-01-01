/**
 * The catalogs as their administrator: one raw request, and for each product where its catalog is, how a user signs in
 * and what the product has. The package's own code takes no part in it.
 */
import { createSign, randomUUID } from "node:crypto";
import { request } from "node:http";
import { awsSigner } from "../../src/sigv4";
import { BUCKET, ISSUER, type Keys, type Product, type Stack } from "./stack";

// oxlint-disable-next-line typescript/no-explicit-any -- what a server answered, read as JavaScript.
export type Loose = any;

export interface Told {
  readonly status: number;
  readonly text: string;
  readonly json: Loose;
}

type Headers = Readonly<Record<string, string>>;

/** Sends one request. The path goes out as it is written. */
export const send = (
  port: number,
  method: string,
  path: string,
  { headers = {}, body }: { readonly headers?: Headers; readonly body?: unknown } = {},
): Promise<Told> =>
  new Promise((resolve, reject) => {
    const text = body === undefined ? "" : typeof body === "string" ? body : JSON.stringify(body);
    const type: Headers = typeof body === "object" ? { "content-type": "application/json" } : {};
    const length = { "content-length": String(Buffer.byteLength(text)) };
    const asked = request(
      { host: "127.0.0.1", port, method, path, headers: { ...type, ...length, ...headers }, timeout: 60_000 },
      (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.on("error", reject);
        response.on("end", () => {
          const answered = Buffer.concat(chunks).toString("utf8");
          let json: Loose;
          try {
            json = JSON.parse(answered);
          } catch {
            json = undefined;
          }
          resolve({ status: response.statusCode ?? 0, text: answered, json });
        });
      },
    );
    asked.on("timeout", () => asked.destroy(new Error(`no answer to ${method} ${path}`)));
    asked.on("error", reject);
    asked.end(text);
  });

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Asks until `work` answers something other than undefined. */
async function until<T>(what: string, work: () => Promise<T | undefined>, seconds = 120): Promise<T> {
  const end = Date.now() + seconds * 1_000;
  for (;;) {
    // oxlint-disable-next-line no-await-in-loop -- each look follows the one before it.
    const found = await work().catch(() => undefined);
    if (found !== undefined) return found;
    if (Date.now() > end) throw new Error(`${what} was not ready`);
    // oxlint-disable-next-line no-await-in-loop -- asked again only after it was not ready.
    await pause(300);
  }
}

/** A token of the sign-in server, which signs what it is asked for. */
export function signedToken(key: string, { audience = "lakekeeper", seconds = 3_600 } = {}): string {
  const now = Math.floor(Date.now() / 1_000);
  const claims = { iss: ISSUER, sub: "live", aud: audience, iat: now, exp: now + seconds, jti: randomUUID() };
  const parts = [{ alg: "RS256", typ: "JWT", kid: "live" }, claims].map((part) =>
    Buffer.from(JSON.stringify(part)).toString("base64url"),
  );
  const text = parts.join(".");
  return `${text}.${createSign("RSA-SHA256").update(text).sign(key, "base64url")}`;
}

/** What a product has, and how the package is connected to it. */
export interface Facts {
  readonly base: string;
  readonly warehouse: string | undefined;
  /** What the package's tree and commands find in it. */
  readonly nested: boolean;
  readonly views: boolean;
  /** Whether a table keeps the snapshots it was registered with. */
  readonly keepsHistory: boolean;
  /** Whether the catalog refuses a warehouse it does not have. */
  readonly knowsWarehouses: boolean;
}

const FACTS: Readonly<Record<Product, Facts>> = (() => {
  const all: Facts = {
    base: "",
    warehouse: undefined,
    nested: true,
    views: true,
    keepsHistory: true,
    knowsWarehouses: true,
  };
  return {
    "iceberg-1.10.1": { ...all, knowsWarehouses: false },
    "iceberg-main": { ...all, knowsWarehouses: false },
    "polaris-1.10.0": { ...all, base: "/api/catalog", warehouse: "lab" },
    "lakekeeper-0.15.3": { ...all, base: "/catalog", warehouse: "lab" },
    "nessie-0.110.2": { ...all, base: "/iceberg", warehouse: "lab", keepsHistory: false },
    "gravitino-2.0.0": { ...all, base: "/iceberg" },
    "unity-catalog-0.8.0": {
      ...all,
      base: "/api/2.1/unity-catalog/iceberg",
      warehouse: "unity",
      nested: false,
      views: false,
    },
    "seaweedfs-4.60": { ...all, warehouse: BUCKET, knowsWarehouses: false },
  };
})();

export const factsOf = (product: Product): Facts => FACTS[product];

export interface Admin {
  readonly port: number;
  /** What stands in front of every address of the catalog. */
  readonly root: string;
  /** What joins the names of a namespace, encoded. */
  readonly separator: string;
  readonly headers: Headers;
  go(method: string, path: string, body?: unknown): Promise<Told>;
}

/** A token of the catalog's own address for `user`. */
export async function ownToken(port: number, base: string, user: Keys, scope: string): Promise<string | undefined> {
  const body = new URLSearchParams({
    grant_type: "client_credentials",
    client_id: user.id,
    client_secret: user.secret,
    scope,
  }).toString();
  const headers = { "content-type": "application/x-www-form-urlencoded" };
  return (await send(port, "POST", `${base}/v1/oauth/tokens`, { headers, body })).json?.access_token;
}

/** Makes the bucket the tables are written to. */
async function makeBucket({ storePort, store }: Stack): Promise<void> {
  const signer = awsSigner(
    { accessKeyId: store.id, secretAccessKey: store.secret },
    { region: "us-east-1", service: "s3" },
  );
  const host = `127.0.0.1:${storePort}`;
  await until("the store", async () => {
    const headers = signer.sign({ method: "PUT", path: `/${BUCKET}`, query: "", host } as never);
    const { status } = await send(storePort, "PUT", `/${BUCKET}`, { headers: { ...headers, host } });
    return status === 200 || status === 409 ? true : undefined;
  });
}

async function makePolaris(port: number, headers: Headers): Promise<void> {
  const location = `s3://${BUCKET}/main`;
  const storageConfigInfo = {
    storageType: "S3",
    allowedLocations: [location],
    roleArn: "arn:aws:iam::123456789012:role/live",
    region: "us-east-1",
    endpoint: "http://store:9000",
    stsEndpoint: "http://store:9000",
    pathStyleAccess: true,
    kmsUnavailable: true,
  };
  const catalog = {
    name: "lab",
    type: "INTERNAL",
    properties: { "default-base-location": location },
    storageConfigInfo,
  };
  const at = "/api/management/v1/catalogs";
  const made = await send(port, "POST", at, { headers, body: { catalog } });
  const grant = { type: "catalog", privilege: "CATALOG_MANAGE_CONTENT" };
  const given = await send(port, "PUT", `${at}/lab/catalog-roles/catalog_admin/grants`, { headers, body: { grant } });
  if (made.status !== 201 || given.status !== 201) throw new Error(`${made.text} ${given.text}`);
}

async function makeLakekeeper(port: number, headers: Headers, { store }: Stack): Promise<void> {
  // Whoever runs the live check accepts the terms of Lakekeeper with this request.
  const terms = await send(port, "POST", "/management/v1/bootstrap", {
    headers,
    body: { "accept-terms-of-use": true },
  });
  const profile = {
    type: "s3",
    bucket: BUCKET,
    "key-prefix": "main",
    endpoint: "http://store:9000",
    region: "us-east-1",
    "path-style-access": true,
    flavor: "s3-compat",
    // It asks the store for temporary keys, which it answers a table with.
    "sts-enabled": true,
  };
  const credential = {
    type: "s3",
    "credential-type": "access-key",
    "access-key-id": store.id,
    "secret-access-key": store.secret,
  };
  const body = { "warehouse-name": "lab", "storage-profile": profile, "storage-credential": credential };
  const made = await send(port, "POST", "/management/v1/warehouse", { headers, body });
  if (terms.status !== 204 || made.status !== 201) throw new Error(`${terms.text} ${made.text}`);
}

/** Waits for the catalog of `stack`, makes what it needs, and answers its administrator. */
export async function adminOf(stack: Stack): Promise<Admin> {
  const { product, port, root, store, signInKey } = stack;
  const { base, warehouse } = factsOf(product);
  const query = warehouse === undefined ? "" : `?warehouse=${warehouse}`;
  // SeaweedFS makes the bucket of its tables itself, a moment after it answers, and Unity Catalog writes to its own disk.
  if (product !== "seaweedfs-4.60" && product !== "unity-catalog-0.8.0") await makeBucket(stack);
  await until(product, async () => {
    const path = product === "lakekeeper-0.15.3" ? "/health" : `${base}/v1/config${query}`;
    return (await send(port, "GET", path)).status < 500 ? true : undefined;
  });
  const signIn = async (): Promise<Headers> => {
    if (signInKey !== undefined) return { authorization: `Bearer ${signedToken(signInKey)}` };
    const user = product === "polaris-1.10.0" ? root : product === "seaweedfs-4.60" ? store : undefined;
    if (user === undefined) return {};
    const scope = product === "polaris-1.10.0" ? "PRINCIPAL_ROLE:ALL" : "catalog";
    return { authorization: `Bearer ${await until("the token", () => ownToken(port, base, user, scope))}` };
  };
  const headers = await signIn();
  if (product === "polaris-1.10.0") await makePolaris(port, headers);
  if (product === "lakekeeper-0.15.3") await makeLakekeeper(port, headers, stack);
  const config = await until("the configuration", async () => {
    const told = await send(port, "GET", `${base}/v1/config${query}`, { headers });
    return told.status === 200 ? { ...told.json.defaults, ...told.json.overrides } : undefined;
  });
  const before = `${base}/v1/${config.prefix === undefined ? "" : `${config.prefix}/`}`;
  const admin: Admin = {
    port,
    root: before,
    separator: config["namespace-separator"] ?? "%1F",
    headers,
    go: (method, path, body) => {
      const type: Headers = typeof body === "string" ? { "content-type": "application/json" } : {};
      return send(port, method, `${before}${path}`, { headers: { ...headers, ...type }, body });
    },
  };
  await until("the first list", async () => ((await admin.go("GET", "namespaces")).status === 200 ? true : undefined));
  return admin;
}

/** Every entry of a list, page after page. */
export async function listAll(admin: Admin, path: string, member: string): Promise<Loose[]> {
  const all: Loose[] = [];
  let token = "";
  do {
    const query = `${path.includes("?") ? "&" : "?"}pageToken=${encodeURIComponent(token)}&pageSize=1000`;
    // oxlint-disable-next-line no-await-in-loop -- each page names the one behind it.
    const { status, json } = await admin.go("GET", `${path}${query}`);
    if (status !== 200) return all;
    all.push(...(json[member] ?? []));
    token = json["next-page-token"] ?? "";
  } while (token !== "");
  return all;
}

/** Everything of the catalog that a write would change: each name, each property and each file of a table or a view. */
export async function stateOf(admin: Admin): Promise<string> {
  const state: string[] = [];
  const spelled = (parts: readonly string[]) => parts.map(encodeURIComponent).join(admin.separator);
  async function below(parent: readonly string[]): Promise<void> {
    const query = parent.length === 0 ? "" : `?parent=${spelled(parent)}`;
    for (const parts of (await listAll(admin, `namespaces${query}`, "namespaces")) as string[][]) {
      // A catalog with one level, or one that lists every depth at once, answers a name that is not below this one.
      if (parts.length !== parent.length + 1) continue;
      const at = `namespaces/${spelled(parts)}`;
      // oxlint-disable-next-line no-await-in-loop -- one namespace after another, so that the state is in order.
      const { properties = {} } = (await admin.go("GET", at)).json ?? {};
      state.push(`${parts.join("/")} ${JSON.stringify(Object.entries(properties).sort())}`);
      for (const kind of ["tables", "views"]) {
        // oxlint-disable-next-line no-await-in-loop -- as above.
        for (const { name } of await listAll(admin, `${at}/${kind}`, "identifiers")) {
          const refs = kind === "tables" ? "?snapshots=refs" : "";
          // oxlint-disable-next-line no-await-in-loop -- as above.
          const { json } = await admin.go("GET", `${at}/${kind}/${encodeURIComponent(name)}${refs}`);
          state.push(`${parts.join("/")} ${kind} ${name} ${json?.["metadata-location"]}`);
        }
      }
      // oxlint-disable-next-line no-await-in-loop -- as above.
      await below(parts);
    }
  }
  await below([]);
  return state.sort().join("\n");
}
