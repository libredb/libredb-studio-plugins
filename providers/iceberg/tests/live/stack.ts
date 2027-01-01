/**
 * The live check's servers: one catalog at a time with the object store it writes to, each image pinned by digest, on a
 * network without a way out, with ports that Docker chooses on this machine alone. Their keys and passwords are made
 * for the run. Everything it starts is removed by `stopStack`, also after a failed start.
 */
import { execFileSync } from "node:child_process";
import { createPublicKey, generateKeyPairSync, randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const IMAGES = {
  store: "cgr.dev/chainguard/minio@sha256:0e37bf3b452dbea1f62d0782961a91304e051460f3b87cfd6bc65a5acdd66560",
  postgres: "postgres@sha256:cc4e2396139bef278ab10859a6c70354cdf388d845381a01ca0aadce12f104c0",
  "iceberg-1.10.1":
    "apache/iceberg-rest-fixture@sha256:f7d679d30ac9c640bdeb2c015dff533cd3c8f1c7d491ebcb5d436f9a42db1d6f",
  "iceberg-main": "apache/iceberg-rest-fixture@sha256:b7ee46b51454ab6fdbe147ed61ae2fa938111ab06f6e9159038f4f98440ec093",
  "polaris-1.10.0": "apache/polaris@sha256:995bc8a05662032b966fb8de4e4fc0c20e08e10eb7cc0f48ee98eb9b1994c101",
  "lakekeeper-0.15.3":
    "quay.io/lakekeeper/catalog@sha256:44c71546537d905e6b0a4c4e0b754998e0f8c65b6eab0b7b3c40849082dfb628",
  "nessie-0.110.2":
    "ghcr.io/projectnessie/nessie@sha256:ddf3938c4f381f8ac90b04b2db13e68136212fafa4575eecdc65f5eba6d557d6",
  "gravitino-2.0.0":
    "apache/gravitino-iceberg-rest@sha256:ddf1886dffc51478813f7ca21e175381fa6bed50e3a4f2597d5e8412d527c99c",
  "unity-catalog-0.8.0":
    "unitycatalog/unitycatalog@sha256:204992385962d650fc452e109a545cb16a83968dde5085b4b717661040957831",
  "seaweedfs-4.60": "chrislusf/seaweedfs@sha256:0a796e4ce986c7ebe3993de8b356ef5c702fe113f18ce999b82f872170e98bae",
} as const;

export type Product = Exclude<keyof typeof IMAGES, "store" | "postgres">;
export const PRODUCTS = Object.keys(IMAGES).filter((name): name is Product => name !== "store" && name !== "postgres");

/** Another prefix lets two runs share one machine. */
const PREFIX = process.env.LIBREDB_LIVE_ICEBERG_PREFIX ?? "libredb-iceberg-live";
const NETWORK = `${PREFIX}-net`;
export const BUCKET = "ice";
/** Who signs the tokens of Lakekeeper, as a container reaches it. */
export const ISSUER = "http://oidc:8000";
const REGION = "us-east-1";

export interface Keys {
  readonly id: string;
  readonly secret: string;
}

const made = (name: string): Keys => ({
  id: `${name}-${randomBytes(6).toString("hex")}`,
  secret: randomBytes(18).toString("hex"),
});

export interface Stack {
  readonly product: Product;
  /** The port of the catalog, and the one of the store its tables are written to. */
  readonly port: number;
  readonly storePort: number;
  readonly store: Keys;
  /** The first user of Polaris, a user of SeaweedFS that only reads, and the client of the sign-in server. */
  readonly root: Keys;
  readonly reader: Keys;
  readonly client: Keys;
  /** The key Lakekeeper's tokens are signed with. */
  readonly signInKey: string | undefined;
}

const docker = (...args: string[]): string => execFileSync("docker", args, { encoding: "utf8", stdio: "pipe" }).trim();

export function stopStack(): void {
  const found = docker("ps", "--all", "--quiet", "--filter", `name=^${PREFIX}-`);
  if (found !== "") docker("rm", "--force", "--volumes", ...found.split("\n"));
  if (docker("network", "ls", "--quiet", "--filter", `name=^${NETWORK}$`) !== "") docker("network", "rm", NETWORK);
}

interface Container {
  readonly image: keyof typeof IMAGES;
  readonly cpus: number;
  readonly memory: number;
  readonly env?: Readonly<Record<string, string>>;
  readonly ports?: readonly number[];
  /** Files of this machine, each at its place in the container. */
  readonly files?: Readonly<Record<string, string>>;
  readonly entrypoint?: string;
}

const optionsOf = ({ image, cpus, memory, env = {}, ports = [], files = {}, entrypoint }: Container): string[] => [
  ...["--network", NETWORK, "--dns", "127.0.0.1", "--cpus", String(cpus), "--memory", `${memory}m`],
  ...ports.flatMap((port) => ["--publish", `127.0.0.1::${port}`]),
  ...Object.entries(env).flatMap(([name, value]) => ["--env", `${name}=${value}`]),
  ...Object.entries(files).flatMap(([at, file]) => ["--volume", `${file}:${at}:ro`]),
  ...(entrypoint === undefined ? [] : ["--entrypoint", entrypoint]),
  IMAGES[image],
];

const start = (name: string, container: Container, ...command: string[]): string =>
  docker(
    ...["run", "--detach", "--name", `${PREFIX}-${name}`, "--network-alias", name],
    ...optionsOf(container),
    ...command,
  );

/** Runs a command of an image to its end. */
const runOnce = (container: Container, ...command: string[]): string =>
  docker("run", "--rm", ...optionsOf(container), ...command);

function portOf(name: string, port: number): number {
  const [line = ""] = docker("port", `${PREFIX}-${name}`, `${port}/tcp`).split("\n");
  return Number(line.slice(line.lastIndexOf(":") + 1));
}

const SEAWEEDFS = [
  ...["mini", "-dir=/data", "-ip=catalog", "-ip.bind=0.0.0.0", "-master.telemetry=false"],
  ...["-s3.config=/live/s3.json", "-s3.port.iceberg=8181", `-tableBucket=${BUCKET}`],
];
const JAVA = { cpus: 1, memory: 1_100 } as const;
const STORE = "http://store:9000";

function startLakekeeper(image: Product, dir: string): void {
  start("pg", { image: "postgres", cpus: 0.3, memory: 300, env: { POSTGRES_PASSWORD: "live" } });
  const url = "postgresql://postgres:live@pg:5432/postgres";
  const env = {
    LAKEKEEPER__PG_DATABASE_URL_READ: url,
    LAKEKEEPER__PG_DATABASE_URL_WRITE: url,
    LAKEKEEPER__PG_ENCRYPTION_KEY: randomBytes(16).toString("hex"),
    LAKEKEEPER__OPENID_PROVIDER_URI: ISSUER,
    LAKEKEEPER__OPENID_AUDIENCE: "lakekeeper",
    LAKEKEEPER__AUTHZ_BACKEND: "allowall",
  };
  const own: Container = { image, cpus: 0.5, memory: 500, env, ports: [8_181] };
  for (let attempt = 1; ; attempt += 1) {
    try {
      runOnce(own, "migrate");
      break;
    } catch (error) {
      if (attempt === 30) throw error;
      execFileSync("sleep", ["1"]);
    }
  }
  // Lakekeeper reads the keys of the sign-in server here. The tokens themselves are signed by the checks.
  const files = { "/live": join(dir, "issuer") };
  const issuer: Container = { image: "gravitino-2.0.0", cpus: 0.2, memory: 128, files, entrypoint: "python" };
  start("oidc", issuer, "-I", "-m", "http.server", "8000", "--directory", "/live");
  start("catalog", own, "serve");
}

/** The store's keys as each server of the Java family reads them. */
const awsEnv = ({ id, secret }: Keys) => ({
  AWS_REGION: REGION,
  AWS_ACCESS_KEY_ID: id,
  AWS_SECRET_ACCESS_KEY: secret,
});

/** Starts `product` with its store, and answers the addresses. Its files are written to `dir`. */
export function startStack(product: Product, dir: string): Stack {
  stopStack();
  docker("network", "create", "--opt", "com.docker.network.bridge.enable_ip_masquerade=false", NETWORK);
  const [store, root, reader, client] = [made("store"), made("root"), made("reader"), made("client")];
  const ownStore = product === "seaweedfs-4.60";
  if (!ownStore && product !== "unity-catalog-0.8.0") {
    const env = { MINIO_ROOT_USER: store.id, MINIO_ROOT_PASSWORD: store.secret };
    start("store", { image: "store", cpus: 0.5, memory: 400, env, ports: [9_000] }, "server", "/data");
  }
  /** Starts a catalog that is told everything by its environment, and answers the port it listens at. */
  const own = (port: number, env: Readonly<Record<string, string>>): number => {
    start("catalog", { image: product, ...JAVA, env, ports: [port] });
    return port;
  };
  let inner = 8_181;
  let signInKey: string | undefined;
  switch (product) {
    case "iceberg-1.10.1":
    case "iceberg-main":
      own(inner, {
        ...awsEnv(store),
        CATALOG_WAREHOUSE: `s3://${BUCKET}/main`,
        CATALOG_IO__IMPL: "org.apache.iceberg.aws.s3.S3FileIO",
        CATALOG_S3_ENDPOINT: STORE,
        CATALOG_S3_PATH__STYLE__ACCESS: "true",
        CATALOG_S3_ACCESS__KEY__ID: store.id,
        CATALOG_S3_SECRET__ACCESS__KEY: store.secret,
      });
      break;
    case "polaris-1.10.0":
      own(inner, {
        ...awsEnv(store),
        POLARIS_BOOTSTRAP_CREDENTIALS: `POLARIS,${root.id},${root.secret}`,
        POLARIS_FEATURES__SUPPORTED_CATALOG_STORAGE_TYPES_: '["S3"]',
      });
      break;
    case "nessie-0.110.2": {
      const s3 = "nessie.catalog.service.s3.default-options";
      inner = own(19_120, {
        "nessie.version.store.type": "IN_MEMORY",
        "nessie.catalog.default-warehouse": "lab",
        "nessie.catalog.warehouses.lab.location": `s3://${BUCKET}/main`,
        [`${s3}.endpoint`]: STORE,
        [`${s3}.path-style-access`]: "true",
        [`${s3}.region`]: REGION,
        [`${s3}.access-key`]: "urn:nessie-secret:quarkus:live.store",
        "live.store.name": store.id,
        "live.store.secret": store.secret,
      });
      break;
    }
    case "gravitino-2.0.0": {
      const at = "GRAVITINO_ICEBERG_REST";
      inner = own(9_001, {
        AWS_REGION: REGION,
        [`${at}_CATALOG_BACKEND`]: "jdbc",
        [`${at}_URI`]: "jdbc:sqlite:/tmp/ice.db",
        [`${at}_JDBC_DRIVER`]: "org.sqlite.JDBC",
        [`${at}_JDBC_USER`]: root.id,
        [`${at}_JDBC_PASSWORD`]: root.secret,
        [`${at}_WAREHOUSE`]: `s3://${BUCKET}/main`,
        [`${at}_IO_IMPL`]: "org.apache.iceberg.aws.s3.S3FileIO",
        [`${at}_S3_ENDPOINT`]: STORE,
        [`${at}_S3_REGION`]: REGION,
        [`${at}_S3_PATH_STYLE_ACCESS`]: "true",
        [`${at}_S3_ACCESS_KEY`]: store.id,
        [`${at}_S3_SECRET_KEY`]: store.secret,
        // With it, every answer with a table holds the keys of the store.
        [`${at}_CREDENTIAL_PROVIDERS`]: "s3-secret-key",
      });
      break;
    }
    case "unity-catalog-0.8.0":
      inner = 8_080;
      writeFileSync(
        join(dir, "server.properties"),
        "server.env=dev\nserver.authorization=disable\nstorage-root.tables=file:///tmp/ice\n",
      );
      start("catalog", {
        image: product,
        ...JAVA,
        ports: [inner],
        files: { "/home/unitycatalog/etc/conf/server.properties": join(dir, "server.properties") },
      });
      break;
    case "seaweedfs-4.60": {
      const identity = ({ id, secret }: Keys, actions: readonly string[]) => ({
        name: id,
        credentials: [{ accessKey: id, secretKey: secret }],
        actions,
      });
      const identities = [
        identity(store, ["Admin", "Read", "Write", "List", "Tagging"]),
        identity(reader, ["Read", "List"]),
      ];
      writeFileSync(join(dir, "s3.json"), JSON.stringify({ identities }));
      const server: Container = { image: product, ...JAVA, ports: [inner, 8_333], files: { "/live": dir } };
      start("catalog", server, ...SEAWEEDFS);
      break;
    }
    case "lakekeeper-0.15.3": {
      const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2_048 });
      signInKey = privateKey.export({ type: "pkcs8", format: "pem" }) as string;
      const about = {
        issuer: ISSUER,
        jwks_uri: `${ISSUER}/jwks`,
        token_endpoint: `${ISSUER}/token`,
        authorization_endpoint: `${ISSUER}/auth`,
        id_token_signing_alg_values_supported: ["RS256"],
        response_types_supported: ["code"],
        subject_types_supported: ["public"],
      };
      const key = { ...createPublicKey(privateKey).export({ format: "jwk" }), use: "sig", alg: "RS256", kid: "live" };
      mkdirSync(join(dir, "issuer", ".well-known"), { recursive: true });
      writeFileSync(join(dir, "issuer", ".well-known", "openid-configuration"), JSON.stringify(about));
      writeFileSync(join(dir, "issuer", "jwks"), JSON.stringify({ keys: [key] }));
      startLakekeeper(product, dir);
    }
  }
  const storePort = ownStore
    ? portOf("catalog", 8_333)
    : product === "unity-catalog-0.8.0"
      ? 0
      : portOf("store", 9_000);
  return { product, port: portOf("catalog", inner), storePort, store, root, reader, client, signInKey };
}
