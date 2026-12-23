/**
 * The S3 record's live acceptance in one module: the targets, the principals and
 * the connections built from them, the acceptance matrix `S3_ACCEPTANCE` as data, the resolver of the provider's own
 * sentences, the evaluator of one step, the matrix cell escaping, and (below) the scenario runners.
 *
 * The package's tests/live/s3-live-check.ts, tests/live/s3-evidence.ts and tests/integration/s3-provider.test.ts all read
 * this module, so the live check, the harness and the replay run the same function for a row. Every step opens the
 * record through the SDK's `serve` (tests/helpers/served.ts), its transport built by the record's own `openTransport`
 * seam over the run's factory: the SDK's `createByteTransport` on a live run, the recorded transport on a replay.
 *
 * A `sentence` is never retyped: it names how the package's own text is obtained, and `resolveS3Sentence` obtains it
 * by calling the package's code with the step's own connection, command or page options:
 *
 *   connection              the refusal buildS3ConnectionOptions throws for the step's connection
 *   console                 the refusal parseS3Command answers for the step's command, with the connection's context
 *   keys                    the refusal readS3KeyScanRequest throws for the step's page options and cursor
 *   upload                  the refusal refuseWrite answers an upload with, on the step's connection
 *   outside-pin             the refusal sourceAddressSentence gives row A97's object
 *   endpoint:host:<h>       the refusal the SDK's validateHost throws for <h>
 *   server:<json>           the message toProviderError gives an S3ServerError built from the measured answer <json>
 *   notice:<id>             the preview sentence <id> of S3_PREVIEW_SENTENCES, its placeholders matching any text
 *   not:<ref>               any refusal other than <ref>'s
 *
 * A step Studio's host refuses before the package is reached (a link-local or private address at the dial, a tunnel)
 * is a host check, not the package's answer: its cell says so (`hostCheck`) with the host title that holds it, no
 * runner runs it, and `HOST_CHECK_STEPS` lists every such step.
 *
 * Loads under Node as well as Bun: the repository root is the working directory when import.meta.dir is absent.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import {
  checkSourceAnswer,
  checkTreeAnswer,
  CONTENT_CHUNK_MAX_BYTES,
  type KeyScanAnswer,
  type KeyScanRequest,
  type ObjectSourcePart,
  type TlsSettings,
  UPLOAD_PART_BYTES,
  type UploadExpected,
  type UploadRequest,
} from "@libredb/provider-sdk/calls";
import type { RequestSigner, SigningInput } from "@libredb/provider-sdk/net";
import { validateHost } from "@libredb/provider-sdk/net";
import { parse as parseYaml } from "yaml";
import { createS3Client, s3TransportOptions } from "../../src/client";
import { buildS3ConnectionOptions, type S3ConnectionInput, s3EndpointText } from "../../src/connection-options";
import { parseS3Command } from "../../src/console/commands";
import { S3_PREVIEW_DEFAULT_ROWS } from "../../src/constants";
import { S3_ERROR_SENTENCES, S3ServerError, toProviderError } from "../../src/errors";
import { readS3KeyScanRequest } from "../../src/key-scan";
import { QueryCancelledError } from "../../src/kinds";
import { joinVirtualKey, shellSpelling, shownName, sourceAddressSentence, splitVirtualKey } from "../../src/names";
import { S3_LINK_SENTENCES } from "../../src/presign";
import { S3_PREVIEW_SENTENCES } from "../../src/preview-render";
import { refuseWrite, S3_UPLOAD, S3_WRITE_KINDS, type S3WriteKind } from "../../src/write-policy";
import { normalizeMessage, type S3FixtureSecret } from "../helpers/evidence-scrub";
import {
  EDITOR,
  type Opening,
  READ_ONLY_CONNECTION,
  type ServedProvider,
  served,
  servedProvider,
} from "../helpers/served";
import {
  answerOf,
  recordingSigner,
  requestOf,
  type S3Exchange,
  type S3RecordedRequest,
  type S3TransportFactory,
  signingInput,
} from "../helpers/wire";
import { keptChecksum, type LiveServer, retentionMode, startUpload, withRetentionBucket } from "./s3-live-uploads";
import { type LiveObject, liveBytes, withLiveObject } from "./s3-live-objects";

export const ROOT: string =
  typeof import.meta.dir === "string" ? path.resolve(import.meta.dir, "../../../..") : process.cwd();
/** The S3 fixture kit, from the repository root. */
export const S3_KIT = "providers/s3/tests/fixtures/docker/s3";
/** The S3 live environment's compose file, from the repository root. */
export const S3_COMPOSE = "providers/s3/tests/fixtures/docker/compose.yml";
if (!existsSync(path.join(ROOT, S3_COMPOSE)))
  throw new Error(`Run this from the repository root: ${S3_COMPOSE} is not here.`);

// ============================================================================
// Targets and principals
// ============================================================================

export type S3Target = "minio" | "minio-region" | "silo" | "silo-tls" | "garage" | "rustfs" | "ceph";
export const S3_TARGET_NAMES: readonly S3Target[] = [
  "minio",
  "minio-region",
  "silo",
  "silo-tls",
  "garage",
  "rustfs",
  "ceph",
];
export type S3Server = "minio" | "silo" | "garage" | "rustfs" | "ceph";

export interface S3TargetSpec {
  readonly label: string;
  readonly port: number;
  readonly tls: boolean;
  /** The signing region every connection of the target writes. */
  readonly region: string;
  /** Which column of seed.sh's special-key table holds this target's outcomes. */
  readonly server: S3Server;
  readonly profile?: string;
}

export const S3_TARGETS: Readonly<Record<S3Target, S3TargetSpec>> = {
  minio: { label: "MinIO", port: 9000, tls: false, region: "us-east-1", server: "minio", profile: "s3-minio" },
  "minio-region": {
    label: "MinIO-R",
    port: 9030,
    tls: false,
    region: "eu-central-1",
    server: "minio",
    profile: "s3-region",
  },
  silo: { label: "Silo", port: 9010, tls: false, region: "us-east-1", server: "silo" },
  "silo-tls": { label: "Silo TLS", port: 9443, tls: true, region: "us-east-1", server: "silo", profile: "s3-tls" },
  garage: { label: "Garage", port: 3900, tls: false, region: "garage", server: "garage" },
  rustfs: { label: "RustFS", port: 9020, tls: false, region: "us-east-1", server: "rustfs" },
  ceph: { label: "Ceph", port: 9040, tls: false, region: "us-east-1", server: "ceph", profile: "s3-ceph" },
};

export type S3Role = "root" | "browse" | "scoped" | "getonly";
export const S3_ROLES: readonly S3Role[] = ["root", "browse", "scoped", "getonly"];
export interface S3Principal {
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
}
export type S3Principals = Readonly<Record<S3Role, S3Principal>>;
const GARAGE_SECRET_FILES: Readonly<Record<S3Role, string>> = {
  root: "rw.secret",
  browse: "browse.secret",
  scoped: "scoped.secret",
  getonly: "none.secret",
};

/** The principals table of the kit's README.md: access key, password and Garage key id per role. */
export function readmeRows(): Readonly<Record<S3Role, { accessKeyId: string; secret: string; garageKeyId: string }>> {
  const rows: Partial<Record<S3Role, { accessKeyId: string; secret: string; garageKeyId: string }>> = {};
  for (const line of readFileSync(path.join(ROOT, S3_KIT, "README.md"), "utf8").split("\n")) {
    const row = /^\| (root|browse|scoped|getonly) \| `([^`]+)` \| `([^`]+)` \| `(GK[0-9a-f]{24})`/.exec(line);
    if (row) rows[row[1] as S3Role] = { accessKeyId: row[2], secret: row[3], garageKeyId: row[4] };
  }
  for (const role of S3_ROLES)
    if (rows[role] === undefined) throw new Error(`${S3_KIT}/README.md has no principals row for ${role}`);
  return rows as Readonly<Record<S3Role, { accessKeyId: string; secret: string; garageKeyId: string }>>;
}

/**
 * The principals of a target: the README's for the MinIO lineage, RustFS and Ceph, whose root must be the compose file's;
 * for Garage the README's key ids and the secrets read from a copy of the s3-garage-keys volume.
 */
export function readS3Principals(target: S3Target, garageKeysDir?: string): S3Principals {
  const rows = readmeRows();
  if (target === "garage") {
    if (garageKeysDir === undefined)
      throw new Error("Pass --garage-keys <copy of the s3-garage-keys volume> for the Garage target.");
    return Object.fromEntries(
      S3_ROLES.map((role) => [
        role,
        {
          accessKeyId: rows[role].garageKeyId,
          secretAccessKey: readFileSync(path.join(garageKeysDir, GARAGE_SECRET_FILES[role]), "utf8").trim(),
        },
      ]),
    ) as unknown as S3Principals;
  }
  const compose = parseYaml(readFileSync(path.join(ROOT, S3_COMPOSE), "utf8"), { merge: true }) as {
    services: Record<string, { environment?: Record<string, string> }>;
  };
  const env = compose.services.minio?.environment ?? {};
  if (env.MINIO_ROOT_USER !== rows.root.accessKeyId || env.MINIO_ROOT_PASSWORD !== rows.root.secret)
    throw new Error(`${S3_KIT}/README.md's root principal is not ${S3_COMPOSE}'s MinIO root`);
  return Object.fromEntries(
    S3_ROLES.map((role) => [role, { accessKeyId: rows[role].accessKeyId, secretAccessKey: rows[role].secret }]),
  ) as unknown as S3Principals;
}

/** The replay signs nothing a server checks: the README's ids, and for Garage a stand-in secret, since no capture holds a signature. */
export function replayPrincipals(target: S3Target): S3Principals {
  if (target !== "garage") return readS3Principals(target);
  const rows = readmeRows();
  return Object.fromEntries(
    S3_ROLES.map((role) => [
      role,
      { accessKeyId: rows[role].garageKeyId, secretAccessKey: `replayed-garage-${role}-secret` },
    ]),
  ) as unknown as S3Principals;
}

/** Every fixture secret of the given principals, labelled, for the scrub and row A65. */
export function fixtureSecrets(target: S3Target, principals: S3Principals): S3FixtureSecret[] {
  return S3_ROLES.map((role) => ({ label: `${target} ${role} secret`, value: principals[role].secretAccessKey }));
}

export interface S3ConnectionPlan {
  readonly role: S3Role;
  /** The pinned bucket (the database field). */
  readonly pin?: string;
  /** Another signing region than the target's. */
  readonly region?: string;
  /** Another host than 127.0.0.1 (A55, A56). */
  readonly host?: string;
  /** Replaces the role's secret (A4). */
  readonly secret?: string;
  /** Replaces the role's access key id (A5). */
  readonly accessKeyId?: string;
  /** A blank key pair (A9). */
  readonly anonymous?: true;
  readonly readOnly?: boolean;
  readonly allowInsecureAuth?: true;
  /** The connection's Sharing links field, left out where the row states none (A69). */
  readonly sharingLinks?: "allow" | "refuse";
  /** The connection's Writes field, left out where the row states none (A76 to A79, and A93 to A98). */
  readonly writes?: "allow" | "refuse";
}

/**
 * One live connection as Studio's host hands it to the record's open: the connection's fields (`ctx.connection`), its
 * TLS settings (`ctx.tls`) and its own read-only mode (`ctx.policy.refuseWrites`).
 */
export interface S3LiveConnection {
  readonly fields: Readonly<{
    host: string;
    port: number;
    user: string;
    password: string;
    database?: string;
    region: string;
    allowInsecureAuth?: true;
    sharingLinks?: "allow" | "refuse";
    writes?: "allow" | "refuse";
  }>;
  readonly tls?: TlsSettings;
  readonly readOnly: boolean;
}

export function s3LiveConnection(
  target: S3Target,
  principals: S3Principals,
  plan: S3ConnectionPlan,
  ca?: string,
): S3LiveConnection {
  const spec = S3_TARGETS[target];
  const principal = principals[plan.role];
  if (spec.tls && ca === undefined)
    throw new Error("Pass --ca <copy of the s3-certs volume>/ca.pem for the silo-tls target.");
  return {
    fields: {
      host: plan.host ?? "127.0.0.1",
      port: spec.port,
      user: plan.anonymous ? "" : (plan.accessKeyId ?? principal.accessKeyId),
      password: plan.anonymous ? "" : (plan.secret ?? principal.secretAccessKey),
      ...(plan.pin === undefined ? {} : { database: plan.pin }),
      region: plan.region ?? spec.region,
      ...(plan.allowInsecureAuth ? { allowInsecureAuth: true as const } : {}),
      ...(plan.sharingLinks === undefined ? {} : { sharingLinks: plan.sharingLinks }),
      ...(plan.writes === undefined ? {} : { writes: plan.writes }),
    },
    ...(spec.tls && ca !== undefined ? { tls: { mode: "verify-full" as const, caCert: ca } } : {}),
    readOnly: plan.readOnly ?? true,
  };
}

/** What the record's open is handed for `connection`, every call's egress service the served helper's pass-through. */
export function s3Opening(connection: S3LiveConnection): Opening {
  return {
    connection: connection.fields,
    ...(connection.tls === undefined ? {} : { tls: connection.tls }),
    policy: connection.readOnly ? READ_ONLY_CONNECTION : EDITOR,
  };
}

/** What the package's connection options are read from for `connection`, as the record's open reads them. */
function connectionInput(connection: S3LiveConnection): S3ConnectionInput {
  return {
    connection: connection.fields,
    ...(connection.tls === undefined ? {} : { tls: connection.tls }),
    refuseWrites: connection.readOnly,
    executionReadOnly: false,
  };
}

// ============================================================================
// The special keys of the kit's seed.sh, the one source of each server's outcome
// ============================================================================

export interface S3SpecialKey {
  /** The key as stored, decoded from the wire form. */
  readonly key: string;
  readonly wire: string;
  readonly outcomes: Readonly<Record<S3Server, string>>;
}

function seg(n: number): string {
  return "abcdefghijklmnopqrstuvwxyz".repeat(10).slice(0, n);
}

function decodeWire(wire: string): string {
  const bytes: number[] = [];
  for (let at = 0; at < wire.length; at++) {
    if (wire[at] === "%") {
      bytes.push(Number.parseInt(wire.slice(at + 1, at + 3), 16));
      at += 2;
    } else bytes.push(wire.charCodeAt(at));
  }
  return new TextDecoder("utf-8", { fatal: true }).decode(new Uint8Array(bytes));
}

export const S3_SPECIAL_KEYS: readonly S3SpecialKey[] = (() => {
  const script = readFileSync(path.join(ROOT, S3_KIT, "seed.sh"), "utf8");
  const table = /^SPECIAL_KEYS='\n([\s\S]*?)\n'$/m.exec(script)?.[1] ?? "";
  const long = `${seg(250)}/${seg(250)}/${seg(250)}/${seg(245)}`;
  return table
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => {
      const [rawWire, minio, silo, garage, rustfs, ceph] = line.split("|");
      const wire = rawWire.replace("@LONG@", long);
      return { key: decodeWire(wire), wire, outcomes: { minio, silo, garage, rustfs, ceph } };
    });
})();

const DOT_KEYS = new Set(["sp/double//slash.txt", "sp/./dot.txt", "sp/x/../dotdot.txt"]);

function bytewise(a: string, b: string): number {
  return Buffer.compare(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));
}

/** The stored special keys of a server, `studio-demo/`-joined, byte order; the dot-segment keys are row A19's. */
export function storedSpecialKeys(server: S3Server, where: "sp" | "all"): string[] {
  return S3_SPECIAL_KEYS.filter((special) => special.outcomes[server] === "stored" && !DOT_KEYS.has(special.key))
    .filter((special) => where === "all" || special.key.startsWith("sp/"))
    .map((special) => `studio-demo/${special.key}`)
    .sort(bytewise);
}

export function storedDotKeys(server: S3Server): string[] {
  return S3_SPECIAL_KEYS.filter((special) => special.outcomes[server] === "stored" && DOT_KEYS.has(special.key)).map(
    (special) => special.key,
  );
}

/** Whether a URL to the key is read as another's: a browser and curl resolve a . or .. segment away. */
const holdsDotSegment = (key: string): boolean => key.split("/").some((segment) => segment === "." || segment === "..");

/** The stored special keys under sp/ a link can name, `studio-demo/`-joined, byte order (row A69). */
function linkedSpecialKeys(server: S3Server): string[] {
  const doubled = storedDotKeys(server).filter((key) => !holdsDotSegment(key));
  return [...storedSpecialKeys(server, "sp"), ...doubled.map((key) => `studio-demo/${key}`)].sort(bytewise);
}

export function seedOutcome(server: S3Server, key: string): string {
  const special = S3_SPECIAL_KEYS.find((row) => row.key === key);
  if (special === undefined) throw new Error(`seed.sh's SPECIAL_KEYS has no ${JSON.stringify(key)}`);
  return special.outcomes[server];
}

// ============================================================================
// The acceptance matrix
// ============================================================================

/** A structured check, evaluated by s3-live-support.ts against the runner's summary of one step. */
export type S3Check =
  | { readonly rows: number }
  | { readonly names: readonly string[] }
  | { readonly pages: readonly number[]; readonly noRepeat: true }
  | { readonly headers: Readonly<Record<string, string>> }
  /** `names`, when given, must equal the observed names exactly and in order: the columns a preview kept. */
  | { readonly notice: string; readonly rows?: number; readonly names?: readonly string[] }
  | { readonly exchanges: 0 };

export type S3Expectation =
  /** `detail` is what the doc renders; `check` is what the live check and the replay compare. */
  | { readonly kind: "ok"; readonly detail: string; readonly check: S3Check }
  /** Refused with the sentence the provider exports under `sentence`; `names` must appear in it. */
  | { readonly kind: "refused"; readonly sentence: string; readonly names?: readonly string[] }
  /** Refused by the provider before any request: the transport records zero exchanges and zero sockets. */
  | { readonly kind: "refused-before-request"; readonly sentence: string }
  | { readonly kind: "not-applicable"; readonly why: string }
  /**
   * Refused by Studio's host before the package is reached, so not the package's answer: `holder` names the host test
   * title that holds the refusal, and stage 4 of S3's move observes it live over a running Studio.
   */
  | { readonly kind: "host-check"; readonly holder: string };

/** One step of a row; a row with one outcome per cell has one step. */
export interface S3Step {
  readonly step: string;
  readonly outcome: S3Expectation;
}

export interface S3AcceptanceRow {
  readonly id: `A${number}` | `A${number}${"b" | "p"}`;
  readonly behaviour: string;
  readonly expect: Readonly<Record<S3Target, readonly S3Step[]>>;
  /** Where each cell's outcome comes from: a server measured live, or the repository file that states the rule. */
  readonly evidence: readonly string[];
}

const ok = (detail: string, check: S3Check): S3Expectation => ({ kind: "ok", detail, check });
const refused = (sentence: string, names?: readonly string[]): S3Expectation =>
  names === undefined ? { kind: "refused", sentence } : { kind: "refused", sentence, names };
const before = (sentence: string): S3Expectation => ({ kind: "refused-before-request", sentence });
const na = (why: string): S3Expectation => ({ kind: "not-applicable", why });
const hostCheck = (holder: string): S3Expectation => ({ kind: "host-check", holder });

/**
 * Studio opens a connection's SSH tunnel and hands the package its far end (`ctx.tunnelFarEnd`); the package's part,
 * the options it reads under a tunnel, is held by its connection-options tests.
 */
const TUNNEL_HOLDER =
  "Studio's SSH tunnel to a package engine, which stage 4 of S3's move opens through a bastion over a running Studio";
/** The host title that refuses a tunnel's link-local far end before it forwards. */
const TUNNEL_FAR_END_HOLDER =
  'tests/unit/lib/db/tunnel-decision.test.ts "refuses a far end that is a link-local or metadata literal on every engine granted a tunnel, in the direct dial\'s sentence"';

/** The host title that refuses a link-local address at a package's dial whatever the flag, and a private one under it. */
const DIAL_HOLDER =
  'tests/security/package-egress-dial.test.ts "a package\'s dial through the egress service is refused for a private address under the flag, and for a link-local address always"';
const one = (outcome: S3Expectation, step = "run"): readonly S3Step[] => [{ step, outcome }];
const steps = (...pairs: readonly (readonly [string, S3Expectation])[]): readonly S3Step[] =>
  pairs.map(([step, outcome]) => ({ step, outcome }));
const holds = one({ kind: "ok", detail: "holds", check: { rows: 0 } });

/** The measured answer a refusal rests on, as the resolver builds it into an S3ServerError. */
function server(
  operation: string,
  status: number,
  code?: string,
  extra: Readonly<{
    message?: string;
    region?: string;
    bucket?: string;
    answeredBucket?: string;
    key?: string;
    method?: "GET" | "HEAD";
    sentToken?: boolean;
    anyNumber?: true;
  }> = {},
): string {
  return `server:${JSON.stringify({ operation, status, ...(code === undefined ? {} : { code }), ...extra })}`;
}

const CEPH_HOST_ONLY = "of the servers as configured here, only Ceph reads an unknown host name as a bucket name";

/** The console's reads of a bucket's settings, by step name. */
const BUCKET_SETTINGS = [
  { step: "policy", command: "get-bucket-policy", operation: "GetBucketPolicy" },
  {
    step: "lifecycle",
    command: "get-bucket-lifecycle-configuration",
    operation: "GetBucketLifecycleConfiguration",
  },
  { step: "cors", command: "get-bucket-cors", operation: "GetBucketCors" },
  { step: "tagging", command: "get-bucket-tagging", operation: "GetBucketTagging" },
  { step: "encryption", command: "get-bucket-encryption", operation: "GetBucketEncryption" },
  { step: "object-lock", command: "get-object-lock-configuration", operation: "GetObjectLockConfiguration" },
  { step: "public-access-block", command: "get-public-access-block", operation: "GetPublicAccessBlock" },
  {
    step: "notification",
    command: "get-bucket-notification-configuration",
    operation: "GetBucketNotificationConfiguration",
  },
] as const;
type BucketSettingStep = (typeof BUCKET_SETTINGS)[number]["step"];

const NOT_CONFIGURED = ok("an empty grid, and the notice that the bucket has none", { rows: 0 });
/** Stands for the server's 403 answer to the step's own operation, which `settingSteps` names. */
const DENIED = "denied";
/** The columns and fields of the settings seed.sh's seed_settings writes, which the servers answer in their own order. */
const CONFIGURED: Readonly<Record<string, S3Expectation>> = {
  policy: ok("one row, the policy's own text", { names: ["Policy"] }),
  lifecycle: ok("one row per rule", { names: ["ID", "Status", "Filter", "Expiration"] }),
  cors: ok("one row per rule", { names: ["ID", "AllowedOrigins", "AllowedMethods", "MaxAgeSeconds"] }),
  tagging: ok("one row per tag", { rows: 2 }),
  encryption: ok("one row per rule", { names: ["ApplyServerSideEncryptionByDefault"] }),
  "public-access-block": ok("one row per switch", {
    headers: {
      BlockPublicAcls: "true",
      IgnorePublicAcls: "true",
      BlockPublicPolicy: "false",
      RestrictPublicBuckets: "false",
    },
  }),
  notification: ok("one row, the topics and their events", { names: ["TopicConfigurations"] }),
};

/** The parts of a bucket's Source every target reads the same way in row A73. */
const SOURCE_READ = {
  overview: "json",
  policy: "json",
  lifecycle: "json",
  protection: "json",
  uploads: "stated",
} as const;

/** One step per setting read: `outcome` of it, where undefined is the server's 501, a read it does not implement. */
function settingSteps(
  bucket: string,
  outcome: (setting: BucketSettingStep) => S3Expectation | typeof DENIED | undefined,
): readonly S3Step[] {
  return BUCKET_SETTINGS.map(({ step, operation }) => {
    const expected = outcome(step);
    if (expected === undefined) return { step, outcome: refused(server(operation, 501, "NotImplemented", { bucket })) };
    if (expected === DENIED) return { step, outcome: refused(server(operation, 403, "AccessDenied", { bucket })) };
    return { step, outcome: expected };
  });
}

/** A version id no server gave out, in the form MinIO, Silo and RustFS write theirs. */
const MISSING_VERSION = {
  bucket: "studio-versions",
  key: "hist/state",
  versionId: "11111111-1111-4111-8111-111111111111",
} as const;

/** Row A74's steps on a server that keeps versions, with its answer to a version id it never gave out. */
function versionSteps(missing: string): readonly S3Step[] {
  return steps(
    ["each", ok("the four texts, newest first", { rows: 4, names: ["state 4", "state 3", "state 2", "state 1"] })],
    [
      "source",
      ok("the text, the metadata and four versions", {
        headers: { parts: "preview,metadata,versions", versions: "4" },
      }),
    ],
    [
      "deleted",
      ok("the metadata says it was deleted, and the versions part lists the marker and the version", {
        headers: { parts: "metadata,versions", versions: "2", latest: "delete marker" },
      }),
    ],
    [
      "suspended",
      ok("the versions part lists the write under suspended versioning first, then the two before it", {
        headers: { parts: "preview,metadata,versions", versions: "3", latest: "version" },
      }),
    ],
    ["missing", refused(missing)],
  );
}

const MIB = 1024 * 1024;
/** The sizes row A90 saves, about the range's bound of 4 MiB. */
const SAVED_SIZES = [
  { step: "0 bytes", size: 0, ranges: 0 },
  { step: "1 byte", size: 1, ranges: 1 },
  { step: "4 MiB", size: 4 * MIB, ranges: 1 },
  { step: "4 MiB + 1", size: 4 * MIB + 1, ranges: 2 },
  { step: "100 MiB", size: 100 * MIB, ranges: 25 },
] as const;

const SAVED_GZIP = ok("the stored gzip, byte for byte", { headers: { "SHA-256": "the stored bytes'" } });

/** Row A92's steps on a server that keeps versions. */
function savedVersionSteps(getonly = ok("the current text", { names: ["state 4"] })): readonly S3Step[] {
  return steps(
    ["each", ok("the four texts, newest first", { rows: 4, names: ["state 4", "state 3", "state 2", "state 1"] })],
    ["superseded", ok("changed, and no byte of the current text", { names: ["changed"] })],
    ["gzip", SAVED_GZIP],
    ["getonly", getonly],
  );
}

/** An upload id of nobody's, in no server's form. */
const MISSING_UPLOAD = { bucket: "studio-versions", key: "uploads/started.bin", uploadId: "nobody" } as const;

/** Row A75: `missing` is the server's own answer to an upload id it does not hold. */
function uploadSteps(missing: string): readonly S3Step[] {
  return steps(
    [
      "each",
      ok("the two uploads with the parts of each: number and size", {
        rows: 2,
        names: ["uploads/a b+c.bin: 1 of 7, 2 of 7", "uploads/started.bin: "],
      }),
    ],
    [
      "source",
      ok("the bucket's Unfinished uploads part lists both, each with its age", {
        names: ["uploads/a b+c.bin", "uploads/started.bin"],
      }),
    ],
    ["none", ok("an empty grid, and the notice that there is none", { rows: 0 })],
    ["missing", refused(missing)],
  );
}

/** What every bucket and key a row writes is named by, so the fixtures' own stay apart (rows A76 to A79, A93 to A98, and A52). */
const WRITTEN = "live-writes";

/** One command per write the console runs, on names no fixture holds (row A76). */
const WRITE_COMMANDS: Readonly<Record<S3WriteKind, string>> = {
  rm: `aws s3 rm s3://studio-demo/${WRITTEN}/a.txt`,
  cp: `aws s3 cp s3://studio-demo/data/table.csv s3://studio-demo/${WRITTEN}/a.csv`,
  mb: `aws s3 mb s3://${WRITTEN}`,
  rb: `aws s3 rb s3://${WRITTEN}`,
  "delete-object": `aws s3api delete-object --bucket studio-demo --key ${WRITTEN}/a.txt`,
  "copy-object": `aws s3api copy-object --bucket studio-demo --key ${WRITTEN}/a.csv --copy-source studio-demo/data/table.csv`,
  "put-object-tagging": `aws s3api put-object-tagging --bucket studio-demo --key ${WRITTEN}/a.txt --tagging '{"TagSet":[]}'`,
  "abort-multipart-upload": `aws s3api abort-multipart-upload --bucket studio-demo --key ${WRITTEN}/a.bin --upload-id x`,
};

/** The two connections of rows A76 and A96 that may not write, by the name their steps carry. */
const HELD_CONNECTIONS = {
  "not allowed": { role: "root", readOnly: false },
  "read-only": { role: "root", writes: "allow", readOnly: true },
} as const satisfies Record<string, S3ConnectionPlan>;

/** The sizes row A93 puts, about the bound of 8 MiB over which a file is sent in parts. */
const PUT_SIZES = [
  { step: "0 bytes", size: 0, parts: 0 },
  { step: "1 byte", size: 1, parts: 0 },
  { step: "8 MiB", size: 8 * MIB, parts: 0 },
  { step: "8 MiB + 1", size: 8 * MIB + 1, parts: 2 },
  { step: "100 MiB", size: 100 * MIB, parts: 13 },
] as const;

/** Row A94's steps: how the file is sent, and what another writer does under its name once the package looked. */
const RACES = (["whole", "in parts"] as const).flatMap((sent) =>
  (["made", "replaced"] as const).map((other) => ({ step: `${other}, ${sent}`, sent, other })),
);

/** Row A98's steps. */
const NOT_HELD = [
  "no retention",
  ok("stored, the file's bytes, and the server keeps the checksum of the parts' own", {
    headers: { sent: "stored", parts: "2", "SHA-256": "the file's", kept: "of both parts, and their count" },
  }),
] as const;
const NOT_HELD_ON_GARAGE = [
  "no retention",
  ok("the same, and Garage keeps that checksum without the count of the parts", {
    headers: { sent: "stored", parts: "2", "SHA-256": "the file's", kept: "of both parts" },
  }),
] as const;
const HELD = [
  "in parts",
  ok("stored, held, the file's bytes, and the server keeps the checksum of the parts' own", {
    headers: {
      sent: "stored",
      parts: "2",
      held: "GOVERNANCE",
      "SHA-256": "the file's",
      kept: "of both parts, and their count",
    },
  }),
] as const;
const CHANGED_ON_ITS_WAY = [
  "a part changed on its way",
  ok("refused as bytes that did not arrive as sent, with no object and no upload left", {
    names: ["not as sent", "0 unfinished", "gone"],
  }),
] as const;

/** What every action is asked for in rows A96 and A97: each is refused before its upload is looked for. */
function uploadRequests(path: string): Readonly<Record<string, UploadRequest>> {
  const at = { path: [path], kind: "object" };
  const expected: UploadExpected = { state: "absent" };
  const size = UPLOAD_PART_BYTES + 1;
  return {
    look: { action: "look", ...at },
    whole: { action: "whole", ...at, expected, mediaType: null, bytes: new Uint8Array(1) },
    begin: { action: "begin", ...at, expected, mediaType: null, size },
    part: { action: "part", ...at, upload: "x", size, number: 2, bytes: new Uint8Array(1) },
    finish: { action: "finish", ...at, upload: "x", expected, size, receipts: ['"a"', '"b"'] },
    abort: { action: "abort", ...at, upload: "x" },
  };
}
const HELD_UPLOADS = uploadRequests(`studio-demo/${WRITTEN}/a.bin`);
/** The bucket row A97's connection is pinned to, and an object of another. */
const UPLOAD_PIN = "studio-demo";
/** The bucket row A98 makes and removes. */
const RETENTION_BUCKET = `i196-${WRITTEN}`;
const PAST_THE_PIN = `studio-empty/${WRITTEN}/a.bin`;

/** Row A78's steps on a server that keeps versions. */
const writtenVersionSteps = (kept: string): readonly S3Step[] =>
  steps(
    [
      "undo",
      ok("each delete and each copy says what is kept, and removing the delete marker brings the object back", {
        names: [
          "The copy is written, and no object was there before it",
          `The copy is written, and the object it replaced is kept${kept}`,
          "The object is deleted behind a delete marker, and its versions are kept",
          "gone",
          "The delete marker is removed",
          "there",
          "The version is deleted for good",
          "The version is deleted for good",
          "gone",
        ],
      }),
    ],
    [
      "missing version",
      ok("refused, and the object is still there", { names: ["refused, nothing written", "there", "2 versions"] }),
    ],
  );

/** An object nobody stored, for a link to it (row A69). */
const MISSING_OBJECT = { bucket: "studio-demo", key: "data/nobody.csv" } as const;

const SILO_TLS_ONLY = "silo-tls runs A1, A2, A14, A37 and A57 only, as on Silo";
type GivenCells = { readonly minio: readonly S3Step[] } & Partial<
  Record<Exclude<S3Target, "minio">, readonly S3Step[]>
>;

/** MinIO-R, Silo, Garage, RustFS and Ceph take MinIO's cell unless given; silo-tls takes Silo's on the rows it runs. */
function cells(
  given: GivenCells,
  tls: "as-silo" | "not-run" = "not-run",
): Readonly<Record<S3Target, readonly S3Step[]>> {
  const silo = given.silo ?? given.minio;
  return {
    minio: given.minio,
    "minio-region": given["minio-region"] ?? given.minio,
    silo,
    "silo-tls": given["silo-tls"] ?? (tls === "as-silo" ? silo : one(na(SILO_TLS_ONLY))),
    garage: given.garage ?? given.minio,
    rustfs: given.rustfs ?? given.minio,
    ceph: given.ceph ?? given.minio,
  };
}

/** One cell per server column of seed.sh's table, MinIO-R as MinIO and silo-tls not run. */
function perServer(build: (server: S3Server) => readonly S3Step[]): Readonly<Record<S3Target, readonly S3Step[]>> {
  return cells({
    minio: build("minio"),
    silo: build("silo"),
    garage: build("garage"),
    rustfs: build("rustfs"),
    ceph: build("ceph"),
  });
}

/** The Field rows head-object answers for a seeded object, in the console's fixed order; a server may add others. */
const HEAD_OBJECT_FIELDS = ["ContentLength", "ETag", "LastModified", "ContentType"];
const HEAD_OBJECT_DETAIL =
  "head-object answers one Field row each for ContentLength, ETag, LastModified and ContentType";

const FIND_FIELDS = ["name", "key", "size", "last_modified", "storage_class"];
const LIVE_FIND_RUN = "live run, 2026-12-22";

const TOP_LEVEL = ["a/", "data/", "dir/", "keys/", "long/", "meta/", "parquet/", "sp/"].map(
  (name) => `studio-demo/${name}`,
);
const DATA_OBJECTS = 13;
const CODECS = ["uncompressed", "snappy", "gzip", "zstd", "brotli", "lz4_raw"] as const;

/**
 * A key's cell from seed.sh's table: `stored` when the server stored it, not applicable when the seed recorded a
 * refusal, and, until the first seed run replaces a `measure` cell (a rule of live-environment.test.ts holds that none
 * is left), not applicable with that reason.
 */
function seededKeyCell(server: S3Server, key: string, stored: S3Expectation): S3Expectation {
  const outcome = seedOutcome(server, key);
  if (outcome === "stored") return stored;
  if (/^[45]\d\d:/.test(outcome)) return na(`the server refused the key at seed with ${outcome.replace(":", " ")}`);
  return na("the first seed run records whether the server stores this key");
}

const LINK_LOCAL_HOSTS = [
  "169.254.169.254",
  "169.254.0.1",
  "fe80::1",
  "fd00:ec2::254",
  "::ffff:169.254.169.254",
  "64:ff9b::a9fe:a9fe",
] as const;
const NUMERIC_HOSTS = ["2852039166", "0xa9fea9fe"] as const;

/** The console refusals of row A51, by step name. */
export const A51_COMMANDS: Readonly<Record<string, string>> = {
  profile: "aws s3 ls s3://studio-demo/ --profile prod",
  "no-sign-request": "aws s3 ls s3://studio-demo/ --no-sign-request",
  "ca-bundle": "aws s3 ls s3://studio-demo/ --ca-bundle /tmp/ca.pem",
  "no-verify-ssl": "aws s3 ls s3://studio-demo/ --no-verify-ssl",
  debug: "aws s3 ls s3://studio-demo/ --debug",
  "region-mismatch": "aws s3 ls s3://studio-demo/ --region ap-south-1",
  "endpoint-mismatch": "aws s3 ls s3://studio-demo/ --endpoint-url http://127.0.0.1:1",
  "get-object-attributes":
    "aws s3api get-object-attributes --bucket studio-demo --key data/table.csv --object-attributes ETag",
  "get-object": "aws s3api get-object --bucket studio-demo --key data/table.csv out.csv",
  sync: "aws s3 sync s3://studio-demo/ ./copy",
  "key-too-long": `aws s3api head-object --bucket studio-demo --key ${"k".repeat(1025)}`,
  "key-nul": "aws s3api head-object --bucket studio-demo --key 'a\u0000b'",
  semicolon: "aws s3 ls s3://studio-demo/; aws s3 rm s3://studio-demo/root.txt",
  and: "aws s3 ls s3://studio-demo/ && aws s3 rm s3://studio-demo/root.txt",
  pipe: "aws s3 ls s3://studio-demo/ | aws s3 rm s3://studio-demo/root.txt",
  substitution: "aws s3 ls s3://studio-demo/$(aws s3 rm s3://studio-demo/root.txt)",
  "second-line": "aws s3 ls s3://studio-demo/\naws s3 rm s3://studio-demo/root.txt",
  "bucket-dotdot": "aws s3api head-object --bucket .. --key k",
  "bucket-space": "aws s3api head-object --bucket 'a b' --key k",
  "key-leading-slash": "aws s3api head-object --bucket studio-demo --key /x",
  "preview-empty-segment": "preview s3://studio-demo//x",
};

/** The write-shaped commands of row A50, by step name. */
export const A50_COMMANDS: Readonly<Record<string, string>> = {
  cp: "aws s3 cp ./local.txt s3://studio-demo/local.txt",
  rm: "aws s3 rm s3://studio-demo/root.txt",
  "put-object": "aws s3api put-object --bucket studio-demo --key x.txt --body x.txt",
  "delete-object": "aws s3api delete-object --bucket studio-demo --key root.txt",
  "create-bucket": "aws s3api create-bucket --bucket studio-new",
};

/** The forged starting tokens of row A66, by step name. */
export const A66_TOKENS: Readonly<Record<string, string>> = {
  random: "q8dZ1vJ0mK3wR7pL",
  array: Buffer.from(JSON.stringify(["a", "b"])).toString("base64"),
  "extra-key": Buffer.from(JSON.stringify({ ContinuationToken: "x", extra: 1 })).toString("base64"),
  "boto-encoded-keys": Buffer.from(
    JSON.stringify({ ContinuationToken: "x", boto_encoded_keys: [["ContinuationToken"]] }),
  ).toString("base64"),
};

export const S3_ACCEPTANCE: readonly S3AcceptanceRow[] = [
  // Connection and Test Connection
  {
    id: "A1",
    behaviour: "Test Connection, root, no pin (ListBuckets, whose answer must parse as ListAllMyBucketsResult)",
    expect: cells({ minio: one(ok("ok, 5 buckets", { rows: 5 }), "test") }, "as-silo"),
    evidence: [
      "MinIO, measured live",
      "Silo, measured live",
      "Garage, measured live",
      "RustFS, measured live",
      "Ceph, measured live",
    ],
  },
  {
    id: "A2",
    behaviour:
      "Test Connection, root, pinned studio-demo: connect and the health read each send one ListObjectsV2 on the pin with max-keys=1, delimiter=/ and encoding-type=url, and no HEAD",
    expect: cells(
      {
        minio: one(
          ok(
            "ok: two ListObjectsV2, connect's probe and the health read's, each with max-keys=1, delimiter=/ and encoding-type=url, no HEAD",
            {
              headers: {
                requests: "2",
                method: "GET",
                "same probe": "yes",
                "max-keys": "1",
                delimiter: "/",
                "encoding-type": "url",
              },
            },
          ),
          "test",
        ),
      },
      "as-silo",
    ),
    evidence: [
      "the S3 provider document Studio held before the move",
      "Garage, measured live",
      "RustFS, measured live",
      "first live run, 2026-10-10",
    ],
  },
  {
    id: "A3",
    behaviour: "Pinned no-such-bucket, root (the ListObjectsV2 probe of A2)",
    expect: cells({
      minio: one(
        refused(server("ListObjectsV2", 404, "NoSuchBucket", { bucket: "no-such-bucket" }), ["no-such-bucket"]),
        "test",
      ),
    }),
    evidence: ["MinIO, measured live", "Garage, measured live", "RustFS, measured live"],
  },
  {
    id: "A4",
    behaviour: "Wrong secret, no pin",
    expect: cells({
      minio: one(refused(server("ListBuckets", 403, "SignatureDoesNotMatch")), "test"),
      garage: one(
        refused(server("ListBuckets", 403, "AccessDenied", { message: "Forbidden: Invalid signature" })),
        "test",
      ),
    }),
    evidence: ["MinIO, measured live", "Garage, measured live", "RustFS, measured live"],
  },
  {
    id: "A4p",
    behaviour:
      "Wrong secret, pinned: the ListObjectsV2 probe carries the error code in its body, so connect sends one GET and no follow-up",
    expect: cells({
      minio: one(refused(server("ListObjectsV2", 403, "SignatureDoesNotMatch", { bucket: "studio-demo" })), "test"),
      garage: one(
        refused(
          server("ListObjectsV2", 403, "AccessDenied", {
            message: "Forbidden: Invalid signature",
            bucket: "studio-demo",
          }),
        ),
        "test",
      ),
    }),
    evidence: [
      "the S3 provider document Studio held before the move",
      "Garage, measured live",
      "RustFS, measured live",
    ],
  },
  {
    id: "A5",
    behaviour: "Unknown access key GKffffffffffffffffffffffff",
    expect: cells({
      minio: one(refused(server("ListBuckets", 403, "InvalidAccessKeyId")), "test"),
      garage: one(
        refused(
          server("ListBuckets", 403, "AccessDenied", { message: "Forbidden: No such key: GKffffffffffffffffffffffff" }),
        ),
        "test",
      ),
    }),
    evidence: ["MinIO, measured live", "Garage, measured live", "RustFS, measured live"],
  },
  {
    id: "A6",
    behaviour: "Connection region us-east-1 (the default), browse studio-demo",
    expect: cells({
      minio: one(ok("ok (any region accepted)", { names: ["studio-demo/root.txt"] }), "browse"),
      "minio-region": one(
        refused(
          server("ListObjectsV2", 400, "AuthorizationHeaderMalformed", {
            region: "eu-central-1",
            bucket: "studio-demo",
          }),
          ["eu-central-1"],
        ),
        "browse",
      ),
      // Garage enforces the region on every call, so the session's connect probe (ListBuckets) is the refused request.
      garage: one(
        refused(server("ListBuckets", 400, "AuthorizationHeaderMalformed", { region: "garage" }), ["garage"]),
        "browse",
      ),
    }),
    evidence: ["AWS S3 behaviour as documented", "Garage, measured live", "RustFS, measured live"],
  },
  {
    id: "A7",
    behaviour: "Connection region not-a-region (negative control), browse studio-demo",
    expect: cells({
      minio: one(ok("ok", { names: ["studio-demo/root.txt"] }), "browse"),
      "minio-region": one(
        refused(
          server("ListObjectsV2", 400, "AuthorizationHeaderMalformed", {
            region: "eu-central-1",
            bucket: "studio-demo",
          }),
          ["eu-central-1"],
        ),
        "browse",
      ),
      // Garage enforces the region on every call, so the session's connect probe (ListBuckets) is the refused request.
      garage: one(
        refused(server("ListBuckets", 400, "AuthorizationHeaderMalformed", { region: "garage" }), ["garage"]),
        "browse",
      ),
      rustfs: one(
        ok("ok, recorded as: RustFS does not enforce the region", { names: ["studio-demo/root.txt"] }),
        "browse",
      ),
    }),
    evidence: ["RustFS, measured live", "Garage, measured live"],
  },
  {
    id: "A8",
    behaviour: "Clock 20 minutes ahead; on Garage also 25 hours behind",
    expect: cells({
      minio: one(refused(server("ListBuckets", 403, "RequestTimeTooSkewed", { anyNumber: true })), "ahead"),
      garage: steps(
        ["ahead", ok("ok (no future bound)", { rows: 5 })],
        [
          "behind",
          refused(
            server("ListBuckets", 400, "InvalidRequest", {
              message: "Bad request: Date is too old",
              anyNumber: true,
            }),
          ),
        ],
      ),
    }),
    evidence: ["Silo, measured live", "Garage, measured live", "RustFS, measured live", "first live run, 2026-10-10"],
  },
  {
    id: "A9",
    behaviour:
      "Blank key pair, with every ambient AWS credential source set in the check's own process: the request carries no authorization and no x-amz header, and the canary listener counts no connection",
    expect: cells({
      minio: steps(
        ["anonymous", refused(server("ListBuckets", 403, "AccessDenied"))],
        [
          "unsigned",
          ok("no authorization, no x-amz header, no canary connection", {
            headers: { authorization: "absent", "x-amz-headers": "0", canary: "0" },
          }),
        ],
      ),
      garage: steps(
        [
          "anonymous",
          refused(
            server("ListBuckets", 403, "AccessDenied", {
              message: "Forbidden: Garage does not support anonymous access yet",
            }),
          ),
        ],
        [
          "unsigned",
          ok("no authorization, no x-amz header, no canary connection", {
            headers: { authorization: "absent", "x-amz-headers": "0", canary: "0" },
          }),
        ],
      ),
      // Ceph answers an unsigned ListBuckets with the anonymous owner's empty list, so the connection opens.
      ceph: steps(
        ["anonymous", ok("an empty list: the anonymous owner has no bucket", { rows: 0 })],
        [
          "unsigned",
          ok("no authorization, no x-amz header, no canary connection", {
            headers: { authorization: "absent", "x-amz-headers": "0", canary: "0" },
          }),
        ],
      ),
    }),
    evidence: [
      "MinIO, measured live",
      "Garage, measured live",
      "Ceph, measured live",
      "the S3 provider document Studio held before the move",
    ],
  },
  {
    id: "A10",
    behaviour: "Scoped principal pinned to studio-demo, then to no-such-bucket (the ListObjectsV2 probe)",
    expect: cells({
      minio: steps(
        ["studio-demo", refused(server("ListObjectsV2", 403, "AccessDenied", { bucket: "studio-demo" }))],
        ["no-such-bucket", refused(server("ListObjectsV2", 403, "AccessDenied", { bucket: "no-such-bucket" }))],
      ),
      garage: steps(
        ["studio-demo", refused(server("ListObjectsV2", 403, "AccessDenied", { bucket: "studio-demo" }))],
        [
          "no-such-bucket",
          refused(server("ListObjectsV2", 404, "NoSuchBucket", { bucket: "no-such-bucket" }), ["no-such-bucket"]),
        ],
      ),
      ceph: steps(
        ["studio-demo", refused(server("ListObjectsV2", 403, "AccessDenied", { bucket: "studio-demo" }))],
        [
          "no-such-bucket",
          refused(server("ListObjectsV2", 404, "NoSuchBucket", { bucket: "no-such-bucket" }), ["no-such-bucket"]),
        ],
      ),
    }),
    evidence: [
      "AWS S3 behaviour as documented",
      "Garage, measured live",
      "RustFS, measured live",
      "Ceph, measured live",
    ],
  },
  {
    id: "A11",
    behaviour:
      "Getonly principal, no pin: ListBuckets, open studio-demo, head-object of data/table.csv; then Test Connection pinned to studio-demo",
    expect: cells({
      minio: steps(
        ["list", ok("buckets listed, filtered by the policy", { rows: 5 })],
        ["open", refused(server("ListObjectsV2", 403, "AccessDenied", { bucket: "studio-demo" }))],
        ["head", ok(HEAD_OBJECT_DETAIL, { names: HEAD_OBJECT_FIELDS })],
        ["pinned", refused(server("ListObjectsV2", 403, "AccessDenied", { bucket: "studio-demo" }))],
      ),
      garage: steps(
        ["list", na("the none key sees no bucket; A12 covers it")],
        ["open", na("the none key sees no bucket; A12 covers it")],
        ["head", na("the none key sees no bucket; A12 covers it")],
        ["pinned", refused(server("ListObjectsV2", 403, "AccessDenied", { bucket: "studio-demo" }))],
      ),
      // Ceph refuses ListBuckets to a user without s3:ListAllMyBuckets instead of filtering the list, so with no pin the
      // session's connect probe is the refused request.
      ceph: steps(
        ["list", refused(server("ListBuckets", 403, "AccessDenied"))],
        ["open", refused(server("ListBuckets", 403, "AccessDenied"))],
        ["head", refused(server("ListBuckets", 403, "AccessDenied"))],
        ["pinned", refused(server("ListObjectsV2", 403, "AccessDenied", { bucket: "studio-demo" }))],
      ),
    }),
    evidence: [
      "AWS S3 behaviour as documented",
      "Garage, measured live",
      "RustFS, measured live",
      "Ceph, measured live",
      "first live run, 2026-10-10",
    ],
  },
  {
    id: "A12",
    behaviour: "Scoped principal, no pin: ListBuckets; on Garage also the none key",
    expect: cells({
      minio: one(ok("studio-scoped only", { names: ["studio-scoped"] }), "scoped"),
      garage: steps(
        [
          "scoped",
          ok("scoped-local and studio-scoped, the same bucket under two names", {
            names: ["scoped-local", "studio-scoped"],
          }),
        ],
        ["none", ok("an empty list", { rows: 0 })],
      ),
      ceph: one(refused(server("ListBuckets", 403, "AccessDenied")), "scoped"),
    }),
    evidence: ["AWS S3 behaviour as documented", "Garage, measured live", "Ceph, measured live"],
  },
  {
    id: "A55",
    behaviour:
      "Endpoints 169.254.169.254, 169.254.0.1, [fe80::1], [fd00:ec2::254], [::ffff:169.254.169.254] and [64:ff9b::a9fe:a9fe], with Connect without TLS ticked and DB_HTTP_BLOCK_PRIVATE_HOSTS unset and again false; then 2852039166 and 0xa9fea9fe",
    expect: cells({
      minio: [
        ...LINK_LOCAL_HOSTS.flatMap((host) => [
          { step: `${host} unset`, outcome: hostCheck(DIAL_HOLDER) },
          { step: `${host} false`, outcome: hostCheck(DIAL_HOLDER) },
        ]),
        ...NUMERIC_HOSTS.map((host) => ({ step: host, outcome: before(`endpoint:host:${host}`) })),
      ],
    }),
    evidence: [
      "the S3 provider document Studio held before the move",
      "`NUMERIC_LABEL` in packages/provider-sdk/src/net/endpoint.ts",
    ],
  },
  {
    id: "A55b",
    behaviour: "DB_HTTP_BLOCK_PRIVATE_HOSTS=true, root, 127.0.0.1",
    expect: cells({ minio: one(hostCheck(DIAL_HOLDER), "blocked") }),
    evidence: [
      "the S3 provider document Studio held before the move",
      "`BLOCKED_HOST` in src/lib/db/http/egress-policy.ts",
    ],
  },
  {
    id: "A63",
    behaviour:
      "Through an SSH tunnel to silo (plain HTTP, no consent); then to silo-tls with verify-full; then a far end 169.254.169.254",
    expect: cells({
      minio: one(na("tunnel check only, on Silo")),
      silo: steps(
        ["plain", hostCheck(TUNNEL_HOLDER)],
        ["tls", hostCheck(TUNNEL_HOLDER)],
        ["link-local", hostCheck(TUNNEL_FAR_END_HOLDER)],
      ),
    }),
    evidence: ["the S3 provider document Studio held before the move"],
  },
  {
    id: "A56",
    behaviour: "Endpoint on the host's first non-loopback IPv4, plain HTTP, no consent; then with consent",
    expect: cells({
      minio: steps(["no-consent", before("connection")], ["consent", refused("not:connection")]),
    }),
    evidence: ["the S3 provider document Studio held before the move"],
  },
  {
    id: "A67",
    behaviour:
      "Host localhost, a name the server does not have as its own, root: Test Connection with no pin, then pinned to studio-demo, which exists",
    expect: cells({
      minio: steps(["unpinned", na(CEPH_HOST_ONLY)], ["pinned", na(CEPH_HOST_ONLY)]),
      ceph: steps(
        [
          "unpinned",
          refused(server("ListBuckets", 404, "NoSuchBucket", { answeredBucket: "localhost" }), ["rgw_dns_name"]),
        ],
        [
          "pinned",
          refused(
            server("ListObjectsV2", 404, "NoSuchBucket", { bucket: "studio-demo", answeredBucket: "localhost" }),
            ["localhost", "studio-demo"],
          ),
        ],
      ),
    }),
    evidence: ["Ceph, measured live"],
  },
  // Listing and the Keys panel
  {
    id: "A13",
    behaviour: "Buckets in the sidebar, root",
    expect: cells({
      minio: one(
        ok("5 rows, sorted bytewise", {
          names: ["studio-bulk", "studio-demo", "studio-empty", "studio-scoped", "studio-versions"],
        }),
        "list",
      ),
      garage: one(
        ok("5 rows, sorted by the provider although Garage answers in random order", {
          names: ["studio-bulk", "studio-demo", "studio-empty", "studio-scoped", "studio-versions"],
        }),
        "list",
      ),
    }),
    evidence: ["Garage, measured live"],
  },
  {
    id: "A14",
    behaviour: "studio-demo top level",
    expect: cells(
      {
        minio: one(
          ok("folders a/, data/, dir/, keys/, long/, meta/, parquet/, sp/ (and ctl/ where stored), then root.txt", {
            names: [...TOP_LEVEL, "studio-demo/root.txt"],
          }),
          "level",
        ),
      },
      "as-silo",
    ),
    evidence: ["the S3 provider document Studio held before the move"],
  },
  {
    id: "A15",
    behaviour: "Folder marker dir/",
    expect: cells({
      minio: one(
        ok("inside dir/: the marker row dir/ and child.txt", {
          names: ["studio-demo/dir/", "studio-demo/dir/child.txt"],
        }),
        "level",
      ),
    }),
    evidence: ["the S3 provider document Studio held before the move", "RustFS, measured live"],
  },
  {
    id: "A16",
    behaviour: "Marker with a body, keys/dirmarker/",
    expect: cells({
      minio: steps(
        [
          "level",
          ok("inside the folder, the marker row with size 9, never hidden", {
            headers: { "studio-demo/keys/dirmarker/": "9 B" },
          }),
        ],
        ["open", ok("its metadata and its preview (marker!!)", { headers: { size_bytes: "9", preview: "marker!!" } })],
      ),
    }),
    evidence: ["the S3 provider document Studio held before the move", "MinIO, measured live"],
  },
  {
    id: "A17",
    behaviour: "Special keys of the S3 kit's seed.sh listed under their exact names and opened",
    expect: perServer((server) =>
      steps(
        ["list", ok("each stored key listed under its exact name", { names: storedSpecialKeys(server, "sp") })],
        ["open", ok("its HEAD and preview succeed", { rows: storedSpecialKeys(server, "all").length })],
      ),
    ),
    evidence: ["MinIO, measured live", "Garage, measured live", "RustFS, measured live"],
  },
  {
    id: "A17b",
    behaviour: "Keys panel prefix sp/with space, and list-objects-v2 with --prefix 'sp/*'",
    expect: cells({
      minio: steps(
        ["keys", ok("answered, names decoded", { names: ["studio-demo/sp/with space.txt"] })],
        ["console", ok("answered, * sent as %2A", { headers: { prefix: "sp%2F%2A" } })],
      ),
    }),
    evidence: ["the S3 provider document Studio held before the move"],
  },
  {
    id: "A18",
    behaviour: "Tab and U+0001 keys",
    expect: perServer((server) =>
      steps(
        [
          "tab",
          seededKeyCell(
            server,
            "sp/tab\tchar.txt",
            ok("listed and opened", { names: ["studio-demo/sp/tab\tchar.txt"] }),
          ),
        ],
        [
          "control",
          seededKeyCell(
            server,
            "ctl/x\u0001y.txt",
            ok("listed and opened", { names: ["studio-demo/ctl/x\u0001y.txt"] }),
          ),
        ],
      ),
    ),
    evidence: ["Garage, measured live"],
  },
  {
    id: "A19",
    behaviour: "//, . and .. keys",
    expect: perServer((server) =>
      storedDotKeys(server).length === 0
        ? steps(["list", ok("not present (refused at seed)", { rows: 0 })], ["open", na("no such key is stored")])
        : steps(
            ["list", ok("listed exactly, never normalised", { rows: storedDotKeys(server).length })],
            [
              "open",
              ok("opened under the key rule of the provider's addressing part", { rows: storedDotKeys(server).length }),
            ],
          ),
    ),
    evidence: ["AWS S3 behaviour as documented", "Garage, measured live", "RustFS, measured live"],
  },
  {
    id: "A20",
    behaviour: "Console head-object of a key starting with /",
    expect: cells({ minio: one(before("console"), "head") }),
    evidence: ["Silo, measured live", "Garage, measured live", "RustFS, measured live"],
  },
  {
    id: "A21",
    behaviour: "studio-bulk/many/: 2,500 objects",
    expect: cells({
      minio: one(
        ok("first page 1,000; Load more 1,000, then 500; no repeat; byte order", {
          pages: [1000, 1000, 500],
          noRepeat: true,
        }),
        "level",
      ),
    }),
    evidence: ["MinIO, measured live", "Garage, measured live", "RustFS, measured live"],
  },
  {
    id: "A22",
    behaviour: "studio-bulk/folders/: 1,100 folders",
    expect: cells({
      minio: one(
        ok("every folder exactly once; page 1 holds 1,000 folders and the next 100", {
          pages: [1000, 100],
          noRepeat: true,
        }),
        "level",
      ),
    }),
    evidence: ["MinIO, measured live"],
  },
  {
    id: "A23",
    behaviour: "studio-bulk/mixed/: 600 objects and 600 folders interleaved",
    expect: cells({
      minio: one(
        ok("every object and folder once; a page that ends on a folder resumes after it", {
          pages: [1000, 200],
          noRepeat: true,
        }),
        "level",
      ),
    }),
    evidence: ["MinIO, measured live"],
  },
  {
    id: "A23b",
    behaviour: "studio-versions level under ver/",
    expect: cells({
      minio: steps(
        [
          "level",
          ok("doc.txt and zz-last.txt present", {
            names: ["studio-versions/ver/doc.txt", "studio-versions/ver/zz-last.txt"],
          }),
        ],
        ["deleted", ok("deleted.txt absent", { rows: 0 })],
      ),
      garage: steps(["level", na("no versioning on Garage")], ["deleted", na("no versioning on Garage")]),
    }),
    evidence: ["the S3 provider document Studio held before the move", "Garage, measured live"],
  },
  {
    id: "A24",
    behaviour:
      "A cursor of the wrong shape handed to the Keys route: not the envelope's spelling, longer than S3_CURSOR_TEXT_MAX_CHARS, or JSON of another shape",
    expect: cells({ minio: steps(["spelling", before("keys")], ["long", before("keys")], ["shape", before("keys")]) }),
    evidence: ["the S3 provider document Studio held before the move"],
  },
  {
    id: "A24b",
    behaviour: "A cursor written by one provider instance handed to a second instance built for the same connection",
    // On studio-bulk/folders/, whose pages are about 65 KB, so the capture stays far under the 512 KiB exchange cap.
    expect: cells({
      minio: one(
        ok("accepted: the next page, no repeat and no gap", { pages: [1000, 100], noRepeat: true }),
        "handover",
      ),
    }),
    evidence: ["the S3 provider document Studio held before the move"],
  },
  {
    id: "A25",
    behaviour: "A cursor of studio-demo reused on studio-scoped or on another prefix",
    expect: cells({ minio: steps(["bucket", before("keys")], ["prefix", before("keys")]) }),
    evidence: ["the S3 provider document Studio held before the move"],
  },
  {
    id: "A26",
    behaviour: "No request carries max-keys=0 or above 1,000 (wire, every capture)",
    expect: cells({ minio: holds }),
    evidence: ["MinIO, measured live", "Garage, measured live"],
  },
  {
    id: "A27",
    behaviour: "No Keys panel request carries start-after (wire)",
    expect: cells({ minio: holds }),
    evidence: ["MinIO, measured live", "Garage, measured live"],
  },
  // Object metadata and preview
  {
    id: "A28",
    behaviour: "Source tab metadata of meta/tagged.txt and data/multipart.bin",
    expect: cells({
      minio: steps(
        [
          "tagged",
          ok("size, ETag, Last-Modified, Content-Type, both meta headers, tag count 2", {
            headers: {
              size_bytes: "12",
              content_type: "text/plain",
              "user_metadata.project": "libredb",
              "user_metadata.owner": "probe",
              tags: "env=probe&tier=gold",
            },
          }),
        ],
        ["multipart", ok("ETag with the -2 suffix", { headers: { size_bytes: "6291456", multipart_parts: "2" } })],
      ),
      garage: steps(
        [
          "tagged",
          ok("size, ETag, Last-Modified, Content-Type, both meta headers; no tag count", {
            headers: {
              size_bytes: "12",
              content_type: "text/plain",
              "user_metadata.project": "libredb",
              "user_metadata.owner": "probe",
              tags: "null",
            },
          }),
        ],
        ["multipart", ok("ETag with the -2 suffix", { headers: { size_bytes: "6291456", multipart_parts: "2" } })],
      ),
    }),
    evidence: ["Silo, measured live", "Garage, measured live", "RustFS, measured live"],
  },
  {
    id: "A29",
    behaviour: "Selecting a folder row sends no HEAD (wire)",
    expect: cells({ minio: holds }),
    evidence: ["MinIO, measured live"],
  },
  {
    id: "A30",
    behaviour: "Ranged read of data/one-mib.bin",
    expect: cells({
      minio: one(
        ok("206 with Content-Range, bytes shown as hex", {
          headers: { "range-status": "206", "preview-origin": "rendered" },
        }),
        "source",
      ),
    }),
    evidence: ["Garage, measured live", "RustFS, measured live"],
  },
  {
    id: "A31",
    behaviour: "Parquet footer by suffix range",
    expect: cells({ minio: one(ok("206", { headers: { "suffix-status": "206" } }), "source") }),
    evidence: ["AWS S3 behaviour as documented"],
  },
  {
    id: "A32",
    behaviour: "data/empty.txt",
    expect: cells({
      minio: one(
        ok("the Source tab says the object is empty; no error", {
          headers: { preview: "The object is empty: 0 bytes." },
        }),
        "source",
      ),
    }),
    evidence: ["Silo, measured live", "RustFS, measured live"],
  },
  {
    id: "A33",
    behaviour: "No request carries a multi-range header (wire)",
    expect: cells({ minio: holds }),
    evidence: ["RustFS, measured live"],
  },
  {
    id: "A35",
    behaviour: "data/rows.ndjson.gz with Content-Encoding: gzip",
    expect: cells({
      minio: one(
        ok("rows decoded from the stored gzip bytes, with notice N-GZIP", { notice: "notice:N-GZIP", rows: 3 }),
        "preview",
      ),
    }),
    evidence: ["MinIO, measured live", "the S3 provider document Studio held before the move"],
  },
  {
    id: "A35b",
    behaviour: "data/bomb.ndjson.gz: 64 MiB of NDJSON stored as about 64 KiB of gzip",
    expect: cells({
      minio: steps(
        [
          "preview",
          ok("rows from the first 1,000,000 decoded bytes only, within the row cap, with notice N-GZIP", {
            notice: "notice:N-GZIP",
            rows: S3_PREVIEW_DEFAULT_ROWS,
          }),
        ],
        ["gets", ok("one GET of the whole stored object", { rows: 1 })],
      ),
    }),
    evidence: ["the S3 provider document Studio held before the move"],
  },
  {
    id: "A36",
    behaviour: "data/rows.ndjson stored as application/octet-stream",
    expect: cells({
      minio: one(ok("previewed as NDJSON rows: detection by extension and content", { rows: 3 }), "preview"),
    }),
    evidence: ["MinIO, measured live"],
  },
  {
    id: "A37",
    behaviour: "Text, CSV (quoted comma and newline), TSV, JSON, truncated JSON, partial NDJSON, UTF-8 boundary",
    expect: cells(
      {
        minio: steps(
          ["csv", ok("4 records, the quoted comma and newline kept", { rows: 4 })],
          ["tsv", ok("4 records", { rows: 4 })],
          ["json", ok("the document as text lines", { rows: 1 })],
          ["truncated-json", ok("shown as text with notice N-JSON-CUT", { notice: "notice:N-JSON-CUT" })],
          ["partial-ndjson", ok("the cut last line stated with notice N-LINE-CUT", { notice: "notice:N-LINE-CUT" })],
          ["utf8-boundary", ok("cut back to a character boundary, with notice N-CUT", { notice: "notice:N-CUT" })],
        ),
      },
      "as-silo",
    ),
    evidence: ["the S3 provider document Studio held before the move"],
  },
  {
    id: "A38",
    behaviour: "parquet/fx-<codec>.parquet for the six codecs, fx-two-groups.parquet, fx-empty.parquet",
    expect: cells({
      minio: [
        ...CODECS.map((codec) => ({
          step: codec,
          outcome: ok("rows, including the struct and list columns", { rows: S3_PREVIEW_DEFAULT_ROWS }),
        })),
        { step: "two-groups", outcome: ok("notice N-PQ-RG0", { notice: "notice:N-PQ-RG0" }) },
        { step: "empty", outcome: ok("notice N-PQ-NO-ROWS", { notice: "notice:N-PQ-NO-ROWS" }) },
      ],
    }),
    evidence: ["Parquet preview, measured on Node and Bun"],
  },
  {
    id: "A39",
    behaviour: "parquet/large/narrow-zstd.parquet; parquet/large/wide-zstd.parquet",
    expect: cells({
      minio: steps(
        [
          "narrow",
          ok(
            "rows for the leading 4 of 5 columns (id, name, amount, d), with notice N-PQ-SOME-COLUMNS naming k = 4 of 5: the fifth passes the value cap",
            { notice: "notice:N-PQ-SOME-COLUMNS", rows: S3_PREVIEW_DEFAULT_ROWS, names: ["id", "name", "amount", "d"] },
          ),
        ],
        [
          "wide",
          ok(
            "rows for the leading 4 of 60 columns (c0_int, c1_str, c2_dbl, c3_date), with notice N-PQ-SOME-COLUMNS naming k = 4 of 60",
            {
              notice: "notice:N-PQ-SOME-COLUMNS",
              rows: S3_PREVIEW_DEFAULT_ROWS,
              names: ["c0_int", "c1_str", "c2_dbl", "c3_date"],
            },
          ),
        ],
      ),
    }),
    evidence: [
      "pyarrow and Polars default files, measured on Node and Bun",
      "the S3 provider document Studio held before the move",
      "tests/unit/preview-parquet.test.ts: k = 4 of 5 and 4 of 60, and the kept names, over the files the raw seed writes, at the shipped limits",
      "the narrow file's fifth column passes the value cap, as a row group larger than the value caps does",
      "first live run, 2026-10-10",
    ],
  },
  {
    id: "A40",
    behaviour: "parquet/bigcells-zstd.parquet",
    expect: cells({
      minio: steps(
        [
          "preview",
          ok("rows of the id column only, with notice N-PQ-SOME-COLUMNS", { notice: "notice:N-PQ-SOME-COLUMNS" }),
        ],
        ["wire", ok("no range request covers the 1 MB string column's chunk", { rows: 0 })],
      ),
    }),
    evidence: ["Parquet preview, measured on Node and Bun"],
  },
  {
    id: "A41",
    behaviour: "parquet/not-parquet.parquet, parquet/truncated.parquet",
    expect: cells({
      minio: steps(
        [
          "not-parquet",
          ok("not a Parquet file: hex with notice N-PQ-MAGIC; nothing else breaks", { notice: "notice:N-PQ-MAGIC" }),
        ],
        [
          "truncated",
          ok("not a readable Parquet file: hex with notice N-PQ-MAGIC; nothing else breaks", {
            notice: "notice:N-PQ-MAGIC",
          }),
        ],
      ),
    }),
    evidence: ["the S3 provider document Studio held before the move"],
  },
  {
    id: "A42",
    behaviour: "data/noext (no Content-Type)",
    expect: cells({
      minio: one(
        ok("shown as hex", { headers: { "preview-origin": "rendered", "preview-language": "plaintext" } }),
        "source",
      ),
    }),
    evidence: ["MinIO, measured live"],
  },
  {
    id: "A45",
    behaviour: "No request carries the attributes query (wire)",
    expect: cells({ minio: holds }),
    evidence: ["Garage, measured live", "the S3 provider document Studio held before the move"],
  },
  // Console
  {
    id: "A43",
    behaviour: "aws s3api list-object-versions --bucket studio-versions --prefix ver/",
    expect: cells({
      minio: one(
        ok("two versions of doc.txt, the delete marker and the version of deleted.txt, zz-last.txt", { rows: 5 }),
        "console",
      ),
      garage: one(
        refused(server("ListObjectVersions", 501, "NotImplemented", { bucket: "studio-versions" })),
        "console",
      ),
    }),
    evidence: ["Garage, measured live", "RustFS, measured live"],
  },
  {
    id: "A74",
    behaviour:
      "The four versions of studio-versions/hist/state, each previewed by its id; the Source of hist/state, of the deleted hist/gone and of hist/suspended, last written while versioning was suspended; a preview by an id the server never gave out",
    expect: cells({
      minio: versionSteps(server("HeadObject", 404, "NoSuchVersion", MISSING_VERSION)),
      ceph: versionSteps(server("HeadObject", 404, "NoSuchKey", MISSING_VERSION)),
      garage: steps(
        ["each", refused(server("ListObjectVersions", 501, "NotImplemented", { bucket: "studio-versions" }))],
        ["source", ok("the last text written, and no versions part", { headers: { parts: "preview,metadata" } })],
        ["deleted", refused(server("HeadObject", 404, "NoSuchKey", { bucket: "studio-versions", key: "hist/gone" }))],
        ["suspended", ok("the last text written, and no versions part", { headers: { parts: "preview,metadata" } })],
        ["missing", refused("version-ignored")],
      ),
    }),
    evidence: ["MinIO, Silo, Garage, RustFS and Ceph, measured live, 2026-12-23"],
  },
  {
    id: "A90",
    behaviour:
      "An object of 0 bytes, 1 byte, 4 MiB, 4 MiB + 1 and 100 MiB saved as a file, a range of at most 4 MiB at a time: the SHA-256 of what was read is that of what was stored",
    expect: cells({
      minio: SAVED_SIZES.map(({ step, size, ranges }) => ({
        step,
        outcome: ok(`${ranges} range(s), and the stored bytes`, {
          headers: { bytes: String(size), ranges: String(ranges), "SHA-256": "the stored bytes'" },
        }),
      })),
    }),
    evidence: ["MinIO, Silo, Garage, RustFS and Ceph, measured live, 2026-12-23"],
  },
  {
    id: "A91",
    behaviour:
      "An object of 4 MiB + 1 in a bucket without versions, replaced by another of the same size, and deleted, after its first range was read",
    expect: cells({
      minio: steps(
        ["replaced", ok("the second range is changed", { headers: { ranges: "1", then: "changed" } })],
        ["deleted", ok("the second range is changed", { headers: { ranges: "1", then: "changed" } })],
      ),
    }),
    evidence: ["MinIO, Silo, Garage, RustFS and Ceph, measured live, 2026-12-23"],
  },
  {
    id: "A92",
    behaviour:
      "The four versions of studio-versions/hist/state, each saved by its id; its current text read by the ETag of the version before it, as a save that a replacement overtook; data/rows.ndjson.gz, stored with Content-Encoding gzip; hist/state as it is now saved with a key that holds s3:GetObject alone",
    expect: cells({
      minio: savedVersionSteps(),
      ceph: savedVersionSteps(
        na("the key cannot list buckets on Ceph, so its connection does not open; A11 covers it"),
      ),
      garage: steps(
        ["each", na("Garage keeps no versions")],
        ["superseded", na("Garage keeps no versions; A91 covers a replaced object")],
        ["gzip", SAVED_GZIP],
        ["getonly", na("Garage grants a key read on a bucket, never one action")],
      ),
    }),
    evidence: [
      "RustFS and Ceph, measured live, 2026-12-23",
      "MinIO, Silo and Garage, each and gzip measured live, 2026-12-23",
    ],
  },
  {
    id: "A93",
    behaviour:
      "A file of 0 bytes, 1 byte, 8 MiB, 8 MiB + 1 and 100 MiB put into studio-demo, over 8 MiB in parts of 8 MiB: the SHA-256 of the object is that of the file",
    expect: cells({
      minio: PUT_SIZES.map(({ step, size, parts }) => ({
        step,
        outcome: ok(`${parts === 0 ? "whole" : `in ${parts} parts`}, and the file's bytes and type`, {
          headers: {
            sent: "stored",
            bytes: String(size),
            parts: String(parts),
            type: "text/x-live",
            "SHA-256": "the file's",
          },
        }),
      })),
    }),
    evidence: ["MinIO, Silo, Garage, RustFS and Ceph, measured live, 2026-12-23"],
  },
  {
    id: "A94",
    behaviour:
      "An object made, and one replaced, by another writer after the package looked and before its write is sent, for a file sent whole and one sent in parts",
    expect: cells({
      minio: RACES.map(({ step }) => ({
        step,
        outcome: ok("changed, and the other writer's object is there", { names: ["changed", "the other writer's"] }),
      })),
      garage: RACES.map(({ step, sent }) => ({
        step,
        outcome:
          sent === "whole"
            ? ok("stored over the other writer's object: Garage checks no condition", {
                names: ["stored", "the file's"],
              })
            : ok("refused, and the other writer's object is there: Garage ends an upload whose key is written", {
                names: ["the upload is gone", "the other writer's"],
              }),
      })),
    }),
    evidence: ["MinIO, Silo, Garage, RustFS and Ceph, measured live, 2026-12-23"],
  },
  {
    id: "A95",
    behaviour:
      "An upload in parts given up after its first part, and one given up while a part is being sent; the first is given up again",
    expect: cells({
      minio: steps(
        [
          "after a part",
          ok("the unfinished upload is gone, no object is there, and the second abort finds nothing to do", {
            names: ["1 unfinished", "aborted", "0 unfinished", "gone", "aborted"],
          }),
        ],
        [
          "during a part",
          ok("nothing of the part that was on its way is left", { names: ["aborted", "0 unfinished", "gone"] }),
        ],
      ),
    }),
    evidence: ["MinIO, Silo, Garage, RustFS and Ceph, measured live, 2026-12-23"],
  },
  {
    id: "A96",
    behaviour:
      "Each action of an upload, on a connection whose Writes field was never set, and on one that allows writes but is set read-only: refused, with no request sent and no socket opened",
    expect: cells({
      minio: Object.keys(HELD_CONNECTIONS).flatMap((held) =>
        Object.keys(HELD_UPLOADS).map((action) => ({ step: `${action}, ${held}`, outcome: before("upload") })),
      ),
    }),
    evidence: ["MinIO, Silo, Garage, RustFS and Ceph, measured live, 2026-12-23"],
  },
  {
    id: "A97",
    behaviour:
      "On a connection pinned to studio-demo: a file put into it, and each action of an upload for an object of studio-empty",
    expect: cells({
      minio: [
        { step: "inside", outcome: ok("stored", { names: ["stored"] }) },
        ...Object.keys(HELD_UPLOADS).map((action) => ({ step: action, outcome: before("outside-pin") })),
      ],
    }),
    evidence: ["MinIO, Silo, Garage, RustFS and Ceph, measured live, 2026-12-23"],
  },
  {
    id: "A98",
    behaviour:
      "A file of 8 MiB + 1 put in two parts, each with its SHA-256: into a bucket without a retention, into one whose default retention holds every object for a day under GOVERNANCE, and with a part whose bytes are changed on their way",
    expect: cells({
      minio: steps(NOT_HELD, HELD, CHANGED_ON_ITS_WAY),
      garage: steps(NOT_HELD_ON_GARAGE, ["in parts", na("Garage has no Object Lock")], CHANGED_ON_ITS_WAY),
    }),
    evidence: ["MinIO, Silo, RustFS and Ceph, measured live, 2026-12-23"],
  },
  {
    id: "A75",
    behaviour:
      "The unfinished uploads of studio-versions and the parts of each; the same uploads in the bucket's Source; those of studio-demo, which has none; the parts of an upload nobody started",
    expect: cells({
      minio: uploadSteps(server("ListParts", 404, "NoSuchUpload", MISSING_UPLOAD)),
      rustfs: uploadSteps(server("ListParts", 400, "InvalidArgument", MISSING_UPLOAD)),
      ceph: uploadSteps(server("ListParts", 404, "NoSuchKey", MISSING_UPLOAD)),
    }),
    evidence: ["MinIO, Silo, Garage, RustFS and Ceph, measured live, 2026-12-23"],
  },
  {
    id: "A69",
    behaviour:
      "A sharing link to every special key under sp/, opened with a plain GET and no credentials; a link of one second, opened after it; a link to an object that is not there; a link on a connection that does not allow them",
    expect: perServer((target) =>
      steps(
        ["opens", ok("each link answers the object's own bytes", { names: linkedSpecialKeys(target) })],
        ["expired", ok("the server refuses it", { headers: { status: target === "garage" ? "400" : "403" } })],
        ["missing", refused(server("HeadObject", 404, "NoSuchKey", MISSING_OBJECT))],
        ["not-allowed", before("not-allowed")],
      ),
    ),
    evidence: ["MinIO, Silo, Garage, RustFS and Ceph, measured live, 2026-12-23"],
  },
  {
    id: "A76",
    behaviour:
      "Each of the eight writes, on a connection whose Writes field was never set, and on one that allows writes but is set read-only: refused, with no request sent and no socket opened",
    expect: cells({
      minio: Object.keys(HELD_CONNECTIONS).flatMap((held) =>
        S3_WRITE_KINDS.map((kind) => ({ step: `${kind}, ${held}`, outcome: before("console") })),
      ),
    }),
    evidence: ["RustFS and Ceph, measured live, 2026-12-23"],
  },
  {
    id: "A77",
    behaviour:
      "A bucket made, made again, removed while it holds an object, emptied and removed; an object copied twice, compared with its source, and deleted twice; a copy's tags kept, replaced and cleared; every special key under sp/ copied and the copy deleted",
    expect: perServer((target) =>
      steps(
        [
          "bucket",
          target === "garage"
            ? // Garage's sentence names the key, so the package withholds it, as it does the key id given here.
              refused(
                server("CreateBucket", 403, "AccessDenied", {
                  bucket: WRITTEN,
                  message: readmeRows().root.garageKeyId,
                }),
              )
            : ok("each step as it says", {
                names: [
                  "The bucket is made",
                  "refused, nothing written",
                  "The copy is written, and no object was there before it",
                  "refused, not empty",
                  "The object is deleted, for good unless the bucket keeps versions",
                  "The bucket is deleted, with any unfinished upload it held",
                  "refused, nothing written",
                ],
              }),
        ],
        [
          "object",
          ok("the copy holds the source's type, metadata and bytes, and a delete is final", {
            names: [
              "The copy is written, and no object was there before it",
              "The copy is written, and it replaced the object that was there, which is gone unless the bucket keeps versions",
              "as its source",
              "The object is deleted, for good unless the bucket keeps versions",
              "refused, nothing written",
            ],
          }),
        ],
        [
          "tags",
          target === "garage"
            ? na("Garage keeps no tags")
            : ok("the copy keeps its source's tags, and each tag set replaces the one before it", {
                names: ["as its source", "The tag set is written", "stage=live", "The object has no tags now", ""],
              }),
        ],
        ["special", ok("each copy has its source's ETag", { names: linkedSpecialKeys(target) })],
      ),
    ),
    evidence: ["RustFS and Ceph, measured live, 2026-12-23"],
  },
  {
    id: "A78",
    behaviour:
      "In studio-versions, which keeps versions: an object copied twice, deleted, brought back by deleting its delete marker, and its two versions deleted by their ids; a delete of a version id the server never gave out",
    expect: cells({
      minio: writtenVersionSteps(" as version ID"),
      garage: steps(
        ["undo", na("Garage keeps no versions")],
        [
          "missing version",
          ok("refused, although Garage would delete the object as it is now", {
            names: ["refused, nothing written", "there", "no versions"],
          }),
        ],
      ),
    }),
    evidence: ["RustFS and Ceph, measured live, 2026-12-23"],
  },
  {
    id: "A79",
    behaviour: "An unfinished upload of one part, aborted, and aborted again",
    expect: cells({
      minio: steps([
        "abort",
        ok("its part is deleted, and the second abort finds no upload", {
          names: ["The upload is aborted, and its 1 part of 7 bytes is deleted", "refused, nothing written"],
        }),
      ]),
    }),
    evidence: ["RustFS and Ceph, measured live, 2026-12-23"],
  },
  {
    id: "A46",
    behaviour: "aws s3api list-buckets",
    expect: cells({ minio: one(ok("5 rows", { rows: 5 }), "console") }),
    evidence: ["MinIO, measured live"],
  },
  {
    id: "A47",
    behaviour:
      "aws s3 ls s3://studio-demo/, aws s3 ls s3://studio-demo/data/ --recursive, and the latter split over two lines with a backslash",
    expect: perServer((server) =>
      steps(
        [
          "top",
          ok("the top level of studio-demo", {
            rows: 9 + (seedOutcome(server, "ctl/x\u0001y.txt") === "stored" ? 1 : 0),
          }),
        ],
        ["recursive", ok("every object under data/", { rows: DATA_OBJECTS })],
        ["continued", ok("the same rows", { rows: DATA_OBJECTS })],
      ),
    ),
    evidence: ["the S3 provider document Studio held before the move"],
  },
  {
    id: "A68",
    behaviour:
      "find s3://studio-demo/data/ --name '*.csv', a find of the last of the 2,500 keys under studio-bulk/many/, and ls --summarize over those keys",
    expect: perServer(() =>
      steps(
        ["demo", ok("data/table.csv alone", { rows: 1, names: FIND_FIELDS })],
        ["last-page", ok("the one key, on the listing's third page", { rows: 1, names: FIND_FIELDS })],
        ["summary", ok("Total Objects: 2500, past the 500 rows shown", { rows: 2_500 })],
      ),
    ),
    evidence: [LIVE_FIND_RUN],
  },
  {
    id: "A48",
    behaviour: "aws s3api head-object --bucket studio-demo --key data/table.csv",
    expect: cells({ minio: one(ok(HEAD_OBJECT_DETAIL, { names: HEAD_OBJECT_FIELDS }), "console") }),
    evidence: ["the S3 provider document Studio held before the move", "first live run, 2026-10-10"],
  },
  {
    id: "A49",
    behaviour: "preview s3://studio-demo/data/table.csv, then preview s3://studio-demo/parquet/fx-zstd.parquet",
    expect: cells({
      minio: steps(["csv", ok("rows", { rows: 4 })], ["parquet", ok("rows", { rows: S3_PREVIEW_DEFAULT_ROWS })]),
    }),
    evidence: ["the S3 provider document Studio held before the move"],
  },
  {
    id: "A50",
    behaviour: "Every write-shaped command the console refuses",
    expect: cells({ minio: Object.keys(A50_COMMANDS).map((step) => ({ step, outcome: before("console") })) }),
    evidence: ["the S3 provider document Studio held before the move"],
  },
  {
    id: "A51",
    behaviour:
      "Every console refusal of a command it does not run, the one-command rule, and the refusals of an object address it cannot read",
    expect: cells({ minio: Object.keys(A51_COMMANDS).map((step) => ({ step, outcome: before("console") })) }),
    evidence: ["the S3 provider document Studio held before the move"],
  },
  {
    id: "A58",
    behaviour: "aws s3api list-objects-v2 --bucket studio-demo --prefix data/ --delimiter /",
    expect: cells({ minio: one(ok("the objects under data/", { rows: DATA_OBJECTS }), "console") }),
    evidence: ["the S3 provider document Studio held before the move"],
  },
  {
    id: "A59",
    behaviour: "aws s3api head-bucket --bucket studio-demo",
    expect: cells({
      minio: one(ok("one Field/Value grid with the members the server sends: none", { rows: 0 }), "console"),
      "minio-region": one(
        ok("one Field/Value grid with the members the server sends: BucketRegion eu-central-1", {
          headers: { BucketRegion: "eu-central-1" },
        }),
        "console",
      ),
      garage: one(ok("one Field/Value grid with the members the server sends: none", { rows: 0 }), "console"),
      rustfs: one(ok("one Field/Value grid with the members the server sends: none", { rows: 0 }), "console"),
    }),
    evidence: ["the S3 provider document Studio held before the move", "first live run, 2026-10-10"],
  },
  {
    id: "A60",
    behaviour: "aws s3api get-object-tagging --bucket studio-demo --key meta/tagged.txt",
    expect: cells({
      minio: one(ok("two rows, env probe and tier gold", { rows: 2 }), "console"),
      garage: one(
        refused(server("GetObjectTagging", 501, "NotImplemented", { bucket: "studio-demo", key: "meta/tagged.txt" })),
        "console",
      ),
    }),
    evidence: ["Garage, measured live"],
  },
  {
    id: "A61",
    behaviour: "aws s3api get-bucket-location --bucket studio-demo",
    expect: cells({
      minio: one(
        ok("one row, LocationConstraint us-east-1", {
          headers: { LocationConstraint: "us-east-1" },
        }),
        "console",
      ),
      "minio-region": one(ok("eu-central-1", { headers: { LocationConstraint: "eu-central-1" } }), "console"),
      garage: one(ok("garage", { headers: { LocationConstraint: "garage" } }), "console"),
      ceph: one(
        ok("default, the name of the zonegroup, which is no signing region", {
          headers: { LocationConstraint: "default" },
        }),
        "console",
      ),
    }),
    evidence: ["MinIO, measured live", "Garage, measured live", "Ceph, measured live", "first live run, 2026-10-10"],
  },
  {
    id: "A62",
    behaviour: "aws s3api get-bucket-versioning --bucket studio-versions",
    expect: cells({
      minio: one(ok("Status Enabled", { headers: { Status: "Enabled" } }), "console"),
      garage: one(
        ok("a grid with no Status, and the note that versioning was never turned on for the bucket", { rows: 0 }),
        "console",
      ),
    }),
    evidence: ["Garage, measured live", "first live run, 2026-10-10"],
  },
  {
    id: "A70",
    behaviour: "Each setting read of studio-empty, whose settings the seed configures",
    expect: cells({
      minio: settingSteps("studio-empty", (setting) =>
        setting === "public-access-block"
          ? undefined
          : ["policy", "lifecycle", "tagging"].includes(setting)
            ? CONFIGURED[setting]
            : NOT_CONFIGURED,
      ),
      silo: settingSteps("studio-empty", (setting) =>
        setting === "public-access-block"
          ? undefined
          : ["policy", "lifecycle", "cors", "tagging"].includes(setting)
            ? CONFIGURED[setting]
            : NOT_CONFIGURED,
      ),
      garage: settingSteps("studio-empty", (setting) =>
        ["lifecycle", "cors"].includes(setting) ? CONFIGURED[setting] : undefined,
      ),
      rustfs: settingSteps("studio-empty", (setting) =>
        ["object-lock", "notification"].includes(setting) ? NOT_CONFIGURED : CONFIGURED[setting],
      ),
      ceph: settingSteps("studio-empty", (setting) =>
        setting === "object-lock" ? NOT_CONFIGURED : CONFIGURED[setting],
      ),
    }),
    evidence: ["seed.sh, seed_settings", "MinIO, Silo, Garage, RustFS and Ceph, measured live, 2026-12-22"],
  },
  {
    id: "A71",
    behaviour: "Each setting read of studio-demo, which has none: an empty grid and the sentence that says so",
    expect: cells({
      minio: settingSteps("studio-demo", (setting) => (setting === "public-access-block" ? undefined : NOT_CONFIGURED)),
      garage: settingSteps("studio-demo", (setting) =>
        ["lifecycle", "cors"].includes(setting) ? NOT_CONFIGURED : undefined,
      ),
      rustfs: settingSteps("studio-demo", () => NOT_CONFIGURED),
      ceph: settingSteps("studio-demo", () => NOT_CONFIGURED),
    }),
    evidence: ["MinIO, Silo, Garage, RustFS and Ceph, measured live, 2026-12-22"],
  },
  {
    id: "A72",
    behaviour: "Each setting read of studio-empty as browse, whose grants name none of them",
    expect: cells({
      minio: settingSteps("studio-empty", (setting) => (setting === "public-access-block" ? undefined : DENIED)),
      garage: settingSteps("studio-empty", (setting) =>
        setting === "lifecycle" ? CONFIGURED.lifecycle : setting === "cors" ? DENIED : undefined,
      ),
      rustfs: settingSteps("studio-empty", () => DENIED),
      ceph: settingSteps("studio-empty", () => DENIED),
    }),
    evidence: [
      "MinIO, Silo, Garage, RustFS and Ceph, measured live, 2026-12-22",
      "Garage reads the lifecycle rules for a key with read alone, measured live, 2026-12-22",
    ],
  },
  {
    id: "A73",
    behaviour: "The Source of studio-empty: seven parts, each its setting, its uploads, its statement or its sentence",
    expect: cells({
      minio: one(
        ok("policy, lifecycle rules and tags; no CORS rules, stated", {
          headers: { ...SOURCE_READ, cors: "stated", tags: "json" },
        }),
        "source",
      ),
      silo: one(
        ok("policy, lifecycle rules, CORS rules and tags", { headers: { ...SOURCE_READ, cors: "json", tags: "json" } }),
        "source",
      ),
      garage: one(
        ok("lifecycle and CORS rules; the policy and the tags each say why they were not read", {
          headers: { ...SOURCE_READ, policy: "unavailable", cors: "json", tags: "unavailable" },
        }),
        "source",
      ),
      rustfs: one(
        ok("policy, lifecycle rules, CORS rules and tags", { headers: { ...SOURCE_READ, cors: "json", tags: "json" } }),
        "source",
      ),
      ceph: one(
        ok("policy, lifecycle rules, CORS rules and tags", { headers: { ...SOURCE_READ, cors: "json", tags: "json" } }),
        "source",
      ),
    }),
    evidence: ["MinIO, Silo, Garage, RustFS and Ceph, measured live, 2026-12-22"],
  },
  {
    id: "A64",
    behaviour: "aws s3 ls s3://studio-demo/ --endpoint-url http://169.254.169.254/",
    expect: cells({ minio: one(before("console"), "console") }),
    evidence: ["the S3 provider document Studio held before the move"],
  },
  {
    id: "A66",
    behaviour: "aws s3api list-objects-v2 --bucket studio-demo --starting-token with a forged token",
    expect: cells({ minio: Object.keys(A66_TOKENS).map((step) => ({ step, outcome: before("console") })) }),
    evidence: ["the S3 provider document Studio held before the move"],
  },
  {
    id: "A66b",
    behaviour: "The same command with a well-formed token taken from a studio-bulk listing",
    expect: cells({
      minio: one(
        ok("sent; the server authorises it with the connection's own key and answers the listing's rows: one request", {
          rows: 1,
        }),
        "foreign",
      ),
    }),
    evidence: [
      "the S3 provider document Studio held before the move",
      "Garage, measured live",
      "first live run, 2026-10-10",
    ],
  },
  // Read-only, signing and bounds
  {
    id: "A52",
    behaviour:
      "Every exchange is GET or HEAD but those of the rows that write, which name what they write; readOnly on and off behave the same",
    expect: cells({
      minio: steps(
        ["wire", ok("holds", { rows: 0 })],
        ["readonly-off", ok("list-buckets answers the same 5 rows", { rows: 5 })],
      ),
    }),
    evidence: ["the S3 provider document Studio held before the move"],
  },
  {
    id: "A53",
    behaviour: "Every x-amz header sent is signed",
    expect: cells({ minio: holds }),
    evidence: ["Silo, measured live"],
  },
  {
    id: "A54",
    behaviour: "Every signed request carries x-amz-content-sha256",
    expect: cells({ minio: holds }),
    evidence: ["Garage, measured live"],
  },
  {
    id: "A65",
    behaviour:
      "No provider message, result cell, notice or thrown error of any row holds a fixture secret in any encoding",
    expect: cells({ minio: holds }),
    evidence: ["the S3 provider document Studio held before the move"],
  },
  {
    id: "A57",
    behaviour: "Cancel during the 1,000-key listing of A21",
    expect: cells(
      {
        minio: steps(
          ["cancel", ok("the run ends cancelled, no further request", { rows: 0 })],
          ["again", ok("the panel can list again", { pages: [1000], noRepeat: true })],
        ),
      },
      "as-silo",
    ),
    evidence: ["the S3 provider document Studio held before the move"],
  },
];

/** The matrix's groups, in the order the S3 provider document Studio held before the move rendered them. */
export const S3_ACCEPTANCE_GROUPS: readonly { readonly title: string; readonly rows: readonly string[] }[] = [
  {
    title: "Connection and Test Connection",
    rows: [
      "A1",
      "A2",
      "A3",
      "A4",
      "A4p",
      "A5",
      "A6",
      "A7",
      "A8",
      "A9",
      "A10",
      "A11",
      "A12",
      "A55",
      "A55b",
      "A63",
      "A56",
      "A67",
    ],
  },
  {
    title: "Listing and the Keys panel",
    rows: [
      "A13",
      "A14",
      "A15",
      "A16",
      "A17",
      "A17b",
      "A18",
      "A19",
      "A20",
      "A21",
      "A22",
      "A23",
      "A23b",
      "A24",
      "A24b",
      "A25",
      "A26",
      "A27",
    ],
  },
  {
    title: "Object metadata and preview",
    rows: [
      "A28",
      "A29",
      "A30",
      "A31",
      "A32",
      "A33",
      "A35",
      "A35b",
      "A36",
      "A37",
      "A38",
      "A39",
      "A40",
      "A41",
      "A42",
      "A45",
    ],
  },
  {
    title: "Console",
    rows: [
      "A43",
      "A74",
      "A75",
      "A69",
      "A76",
      "A77",
      "A78",
      "A79",
      "A90",
      "A91",
      "A92",
      "A93",
      "A94",
      "A95",
      "A96",
      "A97",
      "A98",
      "A46",
      "A47",
      "A68",
      "A48",
      "A49",
      "A50",
      "A51",
      "A58",
      "A59",
      "A60",
      "A61",
      "A62",
      "A64",
      "A66",
      "A66b",
      "A70",
      "A71",
      "A72",
      "A73",
    ],
  },
  { title: "Read-only, signing and bounds", rows: ["A52", "A53", "A54", "A65", "A57"] },
];

// ============================================================================
// The provider's own sentences, and one step's verdict
// ============================================================================

/** What a step ran with, so a sentence is obtained from the package's code for exactly that input. Never recorded. */
export interface S3SentenceContext {
  readonly connection: S3LiveConnection;
  /** The console command the step ran. */
  readonly command?: string;
  /** The Keys panel options the step passed. */
  readonly scan?: KeyScanRequest;
}

/** The provider's text for a ref, and whether digit runs may differ (a skew sentence's minutes). */
export interface S3ResolvedSentence {
  readonly text?: string;
  readonly pattern?: RegExp;
  readonly anyNumber: boolean;
  /** For `not:<ref>`: the sentence the refusal must differ from. */
  readonly not?: S3ResolvedSentence;
}

const OPERATIONS = new Set([
  "ListBuckets",
  "HeadBucket",
  "GetBucketLocation",
  "GetBucketVersioning",
  "ListObjectsV2",
  "ListObjectVersions",
  "ListMultipartUploads",
  "ListParts",
  "HeadObject",
  "GetObject",
  "GetObjectTagging",
  "GetBucketPolicy",
  "GetBucketLifecycleConfiguration",
  "GetBucketCors",
  "GetBucketTagging",
  "GetBucketEncryption",
  "GetObjectLockConfiguration",
  "GetPublicAccessBlock",
  "GetBucketNotificationConfiguration",
  "CreateBucket",
]);

/** The check a ref names accepted the step's input, so the ref names no sentence for that input. */
class S3AcceptedInput extends Error {}

function thrown(run: () => unknown, what: string): string {
  try {
    run();
  } catch (error) {
    return (error as Error).message;
  }
  throw new S3AcceptedInput(`${what} accepted the step's input, so the cell's sentence names no refusal`);
}

/** Matches no message, so `not:` of it matches every refusal. */
const NO_SENTENCE: S3ResolvedSentence = { pattern: /(?!)/, anyNumber: false };

/** A date an hour ahead of now, so a skew answer resolves to the sentence that names the measured minutes. */
const skewedServerDate = () => new Date(Date.now() + 3_600_000).toUTCString();
/** The answers that refuse a request for clock skew: RequestTimeTooSkewed, and Garage's past-window refusal. */
const isSkewAnswer = (answer: { readonly code?: string; readonly message?: string }): boolean =>
  answer.code === "RequestTimeTooSkewed" ||
  (answer.code === "InvalidRequest" && /^(Bad request: )?Date is too old$/.test(answer.message ?? ""));

function connectionOptions(connection: S3LiveConnection) {
  return buildS3ConnectionOptions(connectionInput(connection));
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Every problem with a ref that can be found without a step: an unknown form, an unknown notice id or operation. */
export function sentenceRefFinding(ref: string): string | undefined {
  if (ref.startsWith("not:")) return sentenceRefFinding(ref.slice(4));
  if (["connection", "console", "keys", "not-allowed", "version-ignored", "upload", "outside-pin"].includes(ref))
    return undefined;
  if (/^endpoint:host:\S+$/.test(ref)) return undefined;
  if (ref.startsWith("notice:"))
    return (S3_PREVIEW_SENTENCES as Readonly<Record<string, string>>)[ref.slice(7)] === undefined
      ? `the preview exports no sentence ${ref.slice(7)}`
      : undefined;
  if (ref.startsWith("server:")) {
    try {
      const answer = JSON.parse(ref.slice(7)) as { operation?: string; status?: number };
      if (!OPERATIONS.has(answer.operation ?? "")) return `${ref} names no S3Operation`;
      if (!Number.isInteger(answer.status)) return `${ref} names no status`;
      return undefined;
    } catch {
      return `${ref} is not JSON after server:`;
    }
  }
  return `${ref} is not a sentence ref`;
}

export function resolveS3Sentence(ref: string, context: S3SentenceContext): S3ResolvedSentence {
  if (ref.startsWith("not:")) {
    // An input the named check accepts has no such sentence, so every refusal differs from it.
    try {
      return { anyNumber: false, not: resolveS3Sentence(ref.slice(4), context) };
    } catch (error) {
      if (error instanceof S3AcceptedInput) return { anyNumber: false, not: NO_SENTENCE };
      throw error;
    }
  }
  if (ref === "connection")
    return { text: thrown(() => connectionOptions(context.connection), "buildS3ConnectionOptions"), anyNumber: false };
  if (ref === "console") {
    if (context.command === undefined) throw new Error("a console step names no command");
    const options = connectionOptions(context.connection);
    const parsed = parseS3Command(context.command, {
      endpoint: s3EndpointText(options),
      region: options.region,
      ...(options.pinnedBucket === undefined ? {} : { pinnedBucket: options.pinnedBucket }),
      writes: options.writes,
      ...(options.readOnly === undefined ? {} : { readOnly: options.readOnly }),
    });
    if (parsed.ok)
      throw new Error(
        `the console accepts ${JSON.stringify(context.command)}, so the cell's sentence names no refusal`,
      );
    return { text: parsed.refusal.message, anyNumber: false };
  }
  if (ref === "not-allowed") return { text: S3_LINK_SENTENCES.notAllowed, anyNumber: false };
  if (ref === "upload") {
    const refusal = refuseWrite(S3_UPLOAD, connectionOptions(context.connection));
    if (refusal === undefined)
      throw new Error("the step's connection may write, so the cell's sentence names no refusal");
    return { text: refusal, anyNumber: false };
  }
  if (ref === "outside-pin") {
    const text = sourceAddressSentence("outside-pin", { ...splitVirtualKey(PAST_THE_PIN), pin: UPLOAD_PIN });
    return { text, anyNumber: false };
  }
  if (ref === "version-ignored")
    return {
      text: S3_ERROR_SENTENCES.versionIgnored(
        shownName(MISSING_VERSION.versionId),
        shownName(MISSING_VERSION.key),
        shownName(MISSING_VERSION.bucket),
      ),
      anyNumber: false,
    };
  if (ref === "keys") {
    const scan = context.scan;
    if (scan === undefined) throw new Error("a keys step names no scan");
    return {
      text: thrown(
        () => readS3KeyScanRequest(scan, context.connection.fields.database || undefined),
        "readS3KeyScanRequest",
      ),
      anyNumber: false,
    };
  }
  if (ref.startsWith("endpoint:host:"))
    return {
      text: thrown(
        () =>
          validateHost(ref.slice(14), (message) => {
            throw new Error(message);
          }),
        "validateHost",
      ),
      anyNumber: false,
    };
  if (ref.startsWith("notice:")) {
    const template = (S3_PREVIEW_SENTENCES as Readonly<Record<string, string>>)[ref.slice(7)];
    if (template === undefined) throw new Error(`the preview exports no sentence ${ref.slice(7)}`);
    return {
      pattern: new RegExp(
        `^${template
          .split(/\{[a-zA-Z]+\}/)
          .map(escapeRegExp)
          .join(".+?")}$`,
      ),
      anyNumber: false,
    };
  }
  if (ref.startsWith("server:")) {
    const answer = JSON.parse(ref.slice(7)) as {
      operation: Parameters<typeof toProviderError>[1];
      status: number;
      code?: string;
      message?: string;
      region?: string;
      bucket?: string;
      answeredBucket?: string;
      key?: string;
      versionId?: string;
      uploadId?: string;
      method?: "GET" | "HEAD";
      sentToken?: boolean;
      anyNumber?: true;
    };
    const options = connectionOptions(context.connection);
    const error = new S3ServerError({
      operation: answer.operation,
      method: answer.method ?? (answer.operation.startsWith("Head") ? "HEAD" : "GET"),
      status: answer.status,
      ...(answer.code === undefined ? {} : { code: answer.code }),
      ...(answer.message === undefined ? {} : { message: answer.message }),
      ...(answer.region === undefined ? {} : { region: answer.region }),
      ...(answer.bucket === undefined ? {} : { bucket: answer.bucket }),
      ...(answer.answeredBucket === undefined ? {} : { answeredBucket: answer.answeredBucket }),
      ...(answer.key === undefined ? {} : { key: answer.key }),
      ...(answer.versionId === undefined ? {} : { versionId: answer.versionId }),
      ...(answer.uploadId === undefined ? {} : { uploadId: answer.uploadId }),
      ...(answer.sentToken === undefined ? {} : { sentToken: answer.sentToken }),
      ...(answer.anyNumber === true && isSkewAnswer(answer) ? { serverDate: skewedServerDate() } : {}),
    });
    const mapped = toProviderError(error, answer.operation, {
      region: options.region,
      signs: options.credentials !== null,
      clock: () => new Date(),
      secretForms: options.secretForms,
      endpointText: s3EndpointText(options),
    }) as Error;
    return { text: mapped.message, anyNumber: answer.anyNumber === true };
  }
  throw new Error(`${ref} is not a sentence ref`);
}

/** What a runner observed in one step, as a capture's result records it. */
export interface S3Observed {
  readonly rows?: number;
  readonly names?: readonly string[];
  readonly pages?: readonly number[];
  readonly repeats?: number;
  readonly headers?: Readonly<Record<string, string>>;
  readonly notices?: readonly string[];
}

export interface S3StepSummary {
  readonly step: string;
  /** Present when the step ran to an answer. */
  readonly ok?: S3Observed;
  /** The refusal's message, request ids dropped (normalizeMessage), when the step was refused. */
  readonly refused?: string;
  /** Requests the step sent. */
  readonly exchanges: number;
}

const digits = (text: string) => text.replace(/\d+/g, "#");

function sentenceMatches(message: string, resolved: S3ResolvedSentence): boolean {
  if (resolved.not !== undefined) return !sentenceMatches(message, resolved.not);
  if (resolved.pattern !== undefined) return resolved.pattern.test(message);
  return resolved.anyNumber ? digits(message) === digits(resolved.text ?? "") : message === resolved.text;
}

/** Whether `wanted` appears in `observed` in the same relative order. */
function inOrder(observed: readonly string[], wanted: readonly string[]): boolean {
  let at = 0;
  for (const name of observed) if (name === wanted[at]) at++;
  return at === wanted.length;
}

function checkFailure(check: S3Check, seen: S3Observed, context: S3SentenceContext): string | undefined {
  if ("exchanges" in check) return undefined;
  if ("pages" in check)
    return JSON.stringify(seen.pages) === JSON.stringify(check.pages) && (seen.repeats ?? 0) === 0
      ? undefined
      : `pages ${JSON.stringify(seen.pages)} with ${seen.repeats ?? 0} repeat(s), expected ${JSON.stringify(check.pages)} with none`;
  if ("notice" in check) {
    const resolved = resolveS3Sentence(check.notice, context);
    if (!(seen.notices ?? []).some((notice) => sentenceMatches(notice, resolved)))
      return `no notice matching ${check.notice} among ${JSON.stringify(seen.notices ?? [])}`;
    if (check.rows !== undefined && seen.rows !== check.rows) return `${seen.rows} rows, expected ${check.rows}`;
    if (check.names !== undefined && JSON.stringify(seen.names ?? []) !== JSON.stringify(check.names))
      return `names ${JSON.stringify(seen.names ?? [])}, expected exactly ${JSON.stringify(check.names)}`;
    return undefined;
  }
  if ("names" in check)
    return inOrder(seen.names ?? [], check.names)
      ? undefined
      : `names ${JSON.stringify(seen.names)} do not hold ${JSON.stringify(check.names)} in order`;
  if ("headers" in check) {
    const wrong = Object.entries(check.headers).filter(([name, value]) => (seen.headers ?? {})[name] !== value);
    return wrong.length === 0
      ? undefined
      : wrong
          .map(
            ([name, value]) =>
              `${name} is ${JSON.stringify((seen.headers ?? {})[name] ?? null)}, expected ${JSON.stringify(value)}`,
          )
          .join("; ");
  }
  return seen.rows === check.rows ? undefined : `${seen.rows} rows, expected ${check.rows}`;
}

/**
 * The verdict of one step: undefined when the summary is what the expectation says, else why not. `sockets` is the
 * number of sockets the step opened, known on a live run only; the replay passes 0.
 */
export function checkS3Step(
  expectation: S3Expectation,
  summary: S3StepSummary,
  context: S3SentenceContext,
  sockets: number,
): string | undefined {
  switch (expectation.kind) {
    case "not-applicable":
      return `${summary.step} ran, but the cell is not applicable: ${expectation.why}`;
    case "host-check":
      return `${summary.step} ran, but the cell is Studio's host check: ${expectation.holder}`;
    case "ok":
      if (summary.refused !== undefined) return `refused: ${summary.refused}`;
      if ("exchanges" in expectation.check && summary.exchanges !== 0)
        return `${summary.exchanges} request(s) sent, expected none`;
      return checkFailure(expectation.check, summary.ok ?? {}, context);
    case "refused":
    case "refused-before-request": {
      if (summary.refused === undefined) return `answered ${JSON.stringify(summary.ok)}, expected a refusal`;
      if (!sentenceMatches(summary.refused, resolveS3Sentence(expectation.sentence, context)))
        return `refused with ${JSON.stringify(summary.refused)}, which is not ${expectation.sentence}`;
      if (expectation.kind === "refused") {
        const missing = (expectation.names ?? []).filter((name) => !summary.refused?.includes(name));
        return missing.length === 0 ? undefined : `the refusal does not name ${missing.join(", ")}`;
      }
      return summary.exchanges === 0 && sockets === 0
        ? undefined
        : `${summary.exchanges} request(s) and ${sockets} socket(s) before the refusal, expected none`;
    }
  }
}

// ============================================================================
// Matrix cell escaping
// ============================================================================

/**
 * Escapes a Markdown table cell: backslashes first, so a cell holding `\|` keeps both characters, then pipes, and
 * angle brackets, so a placeholder such as `<codec>` is not read as an HTML tag.
 */
export function escapeMatrixCell(text: string): string {
  return text.replace(/\\/g, "\\\\").replace(/[|<>]/g, "\\$&");
}

// ============================================================================
// The runners: one function per step of each row, shared by the live check, the harness and the replay
// ============================================================================

export interface S3RunContext {
  readonly target: S3Target;
  readonly principals: S3Principals;
  /** The TLS fixture's CA as PEM text, for silo-tls. */
  readonly ca?: string;
  /** The factory every session of the run builds its transport with: the SDK's wrapped by a recorder, or a replay. */
  readonly createTransport: S3TransportFactory;
  /** The signing clock a session of the run gets for a scenario offset; a replay ignores the offset, which its recording holds. */
  readonly clockFor: (offsetMs: number) => () => Date;
  readonly signerWrapper: (signer: RequestSigner) => RequestSigner;
  /** Names the step the next requests belong to. */
  readonly setStep: (step: string) => void;
  /** Sockets opened so far; the replay answers 0. */
  readonly sockets: () => number;
  /** Every signed request of the run so far, as a capture records it (the wire rows read it). */
  readonly recorded: () => readonly S3RecordedRequest[];
  /** Live runs only: what rows A9, A56 and A65 need from the process. */
  readonly live?: {
    readonly nonLoopbackIPv4: string;
    /** Sets every ambient AWS credential source and returns its undo. */
    readonly setAmbientCredentials: () => () => void;
    readonly canaryConnections: () => number;
    readonly secretHits: () => number;
  };
}

export interface S3StepRun {
  readonly summary: S3StepSummary;
  readonly context: S3SentenceContext;
  readonly sockets: number;
  /** A refused step's cause chain, outermost first, unmasked: row A65 searches it; the captures never hold it. */
  readonly causes?: readonly string[];
}

/** How deep a refusal's cause chain is followed, so a cause that points back at itself still ends. */
const CAUSE_DEPTH = 8;

function causeChain(error: unknown): string[] {
  const causes: string[] = [];
  let cause = error instanceof Error ? error.cause : undefined;
  while (cause !== undefined && causes.length < CAUSE_DEPTH) {
    causes.push(cause instanceof Error ? cause.message : String(cause));
    cause = cause instanceof Error ? cause.cause : undefined;
  }
  return causes;
}

/** What row A65 searches in one step: its refusal, every message of that refusal's cause chain, and its answer. */
export function s3SecretMaterial(stepRun: S3StepRun): string[] {
  const { summary } = stepRun;
  return [
    ...(summary.refused === undefined ? [] : [summary.refused]),
    ...(stepRun.causes ?? []),
    ...(summary.ok === undefined ? [] : [JSON.stringify(summary.ok)]),
  ];
}

interface SeenRequest {
  readonly method: string;
  readonly path: string;
  readonly query: string;
  readonly headers: Readonly<Record<string, string>>;
  status?: number;
}

/** The requests one row run sent, as the record asked for them, with each answer's status. */
interface Wire {
  readonly createTransport: S3TransportFactory;
  readonly seen: SeenRequest[];
  signs: number;
}

function observe(factory: S3TransportFactory): Wire {
  const wire: Wire = {
    seen: [],
    signs: 0,
    createTransport: (options) => {
      const inner = factory(options);
      return {
        async request(request) {
          const entry: SeenRequest = {
            method: request.method,
            path: request.target.path,
            query: request.target.query,
            headers: { ...(request.headers ?? {}) },
          };
          wire.seen.push(entry);
          const response = await inner.request(request);
          entry.status = response.status;
          return response;
        },
        close: () => inner.close(),
      };
    },
  };
  return wire;
}

type S3StepFunction = (run: S3RunContext, wire: Wire) => Promise<S3StepRun>;

/**
 * One connection to the served record over the run's wire: the record's `openTransport` seam builds the session's
 * transport with the options the record's own `s3TransportOptions` states, its signer wrapped by the run's and counted,
 * and the run's signing clock at the scenario's offset.
 */
export function servedS3(
  run: Pick<S3RunContext, "clockFor" | "signerWrapper">,
  createTransport: S3TransportFactory,
  connection: S3LiveConnection,
  offsetMs = 0,
  onSign: () => void = () => undefined,
): ServedProvider {
  return servedProvider(
    s3Opening(connection),
    served({
      openTransport: (options, socketEgress, clock) => {
        const transportOptions = s3TransportOptions(options, socketEgress, clock);
        const { signer } = transportOptions;
        if (signer === undefined) return createTransport(transportOptions);
        const wrapped = run.signerWrapper(signer);
        return createTransport({
          ...transportOptions,
          signer: {
            headerNames: wrapped.headerNames,
            sign(input) {
              onSign();
              return wrapped.sign(input);
            },
          },
        });
      },
      clock: run.clockFor(offsetMs),
    }),
  );
}

function provider(run: S3RunContext, wire: Wire, connection: S3LiveConnection, offsetMs = 0): ServedProvider {
  return servedS3(run, wire.createTransport, connection, offsetMs, () => {
    wire.signs++;
  });
}

/** Runs one step: its answer, or its refusal's message as a summary records it. */
async function step(
  run: S3RunContext,
  wire: Wire,
  name: string,
  context: S3SentenceContext,
  body: () => Promise<S3Observed>,
): Promise<S3StepRun> {
  run.setStep(name);
  const requests = wire.seen.length;
  const sockets = run.sockets();
  let summary: S3StepSummary;
  let causes: string[] = [];
  try {
    const ok = await body();
    summary = { step: name, ok, exchanges: wire.seen.length - requests };
  } catch (error) {
    summary = {
      step: name,
      refused: normalizeMessage(error instanceof Error ? error.message : String(error)),
      exchanges: wire.seen.length - requests,
    };
    causes = causeChain(error);
  }
  return { summary, context, sockets: run.sockets() - sockets, ...(causes.length === 0 ? {} : { causes }) };
}

/** One step on a wire of its own, outside any row. */
export function runS3Step(
  run: S3RunContext,
  name: string,
  context: S3SentenceContext,
  body: () => Promise<S3Observed>,
): Promise<S3StepRun> {
  return step(run, observe(run.createTransport), name, context, body);
}

const connectionOf = (run: S3RunContext, plan: S3ConnectionPlan) =>
  s3LiveConnection(run.target, run.principals, plan, run.ca);

async function withProvider<T>(p: ServedProvider, body: (p: ServedProvider) => Promise<T>): Promise<T> {
  try {
    await p.connect();
    return await body(p);
  } finally {
    await p.disconnect();
  }
}

/**
 * Runs a step on a provider connected before the step's count starts, so a refusal the console or the Keys route
 * gives before any request counts no exchange, while the session's own connect probe is not the step's. A connect
 * that fails becomes the step's refusal.
 */
async function onConnected(
  run: S3RunContext,
  wire: Wire,
  name: string,
  context: S3SentenceContext,
  body: (p: ServedProvider) => Promise<S3Observed>,
): Promise<S3StepRun> {
  const p = provider(run, wire, context.connection);
  run.setStep(name);
  let failure: unknown;
  try {
    await p.connect();
  } catch (error) {
    failure = error;
  }
  try {
    return await step(run, wire, name, context, async () => {
      if (failure !== undefined) throw failure;
      return body(p);
    });
  } finally {
    await p.disconnect();
  }
}

/** POST /api/db/test-connection's calls (connect, then getHealth), then the bucket count the sidebar would show. */
async function testConnection(p: ServedProvider): Promise<S3Observed> {
  return withProvider(p, async () => {
    await p.getHealth();
    return { rows: (await p.listObjects([], "bucket")).length };
  });
}

async function bucketNames(p: ServedProvider): Promise<S3Observed> {
  return withProvider(p, async () => {
    const names = (await p.listObjects([], "bucket")).map((object) => object.name);
    return { rows: names.length, names };
  });
}

/**
 * The keys route's checks on one level page, which the route keeps private, so a page the route would answer with a
 * 500 fails the live check and the replay too: keys and prefixes together fit in count, every prefix ends at the
 * first "/" after the pattern, every key sits directly under the pattern and is not empty, nothing is listed twice.
 */
export function levelPageDefect(
  pattern: string,
  count: number,
  page: Pick<KeyScanAnswer, "keys" | "prefixes">,
): string | undefined {
  const prefixes = page.prefixes ?? [];
  const entries = prefixes.length + page.keys.length;
  if (entries > count) return `the level page holds ${entries} entries, more than its count of ${count}`;
  const seen = new Set<string>();
  for (const prefix of prefixes) {
    const first = prefix.indexOf("/", pattern.length);
    if (!prefix.startsWith(pattern) || first === -1 || first !== prefix.length - 1)
      return `the level page holds the folder ${JSON.stringify(prefix)}, which is outside the level of ${JSON.stringify(pattern)}`;
    if (seen.has(prefix)) return `the level page holds ${JSON.stringify(prefix)} twice`;
    seen.add(prefix);
  }
  for (const key of page.keys) {
    if (key === "" || !key.startsWith(pattern) || key.slice(pattern.length).includes("/"))
      return `the level page holds the key ${JSON.stringify(key)}, which is outside the level of ${JSON.stringify(pattern)}`;
    if (seen.has(key)) return `the level page holds ${JSON.stringify(key)} twice`;
    seen.add(key);
  }
  return undefined;
}

/** A Keys panel walk of one level, page after page, as the panel's Load more asks for it. */
async function walk(
  p: ServedProvider,
  pattern: string,
  maxPages = 20,
  count = 1000,
): Promise<S3Observed & { cursor: string }> {
  const names: string[] = [];
  const pages: number[] = [];
  const headers: Record<string, string> = {};
  let cursor = "0";
  do {
    // oxlint-disable-next-line no-await-in-loop -- each page starts from the cursor of the page before it.
    const page = await p.scanKeysPage({ cursor, pattern, count, level: true });
    const defect = levelPageDefect(pattern, count, page);
    if (defect !== undefined) throw new Error(defect);
    const entries = [...(page.prefixes ?? []), ...page.keys];
    names.push(...entries);
    pages.push(entries.length);
    Object.assign(headers, page.types ?? {});
    cursor = page.cursor;
  } while (cursor !== "0" && pages.length < maxPages);
  return { names, pages, repeats: names.length - new Set(names).size, headers, rows: names.length, cursor };
}

function valueText(value: unknown): string {
  return value === null || value === undefined ? "" : typeof value === "object" ? JSON.stringify(value) : String(value);
}

/** A console command's answer: its rows, its columns or Field/Value grid, and its warnings. */
async function consoleRun(p: ServedProvider, command: string, queryId?: string): Promise<S3Observed> {
  const result = await p.query(command, queryId);
  const grid = result.fields.length === 2 && result.fields[0] === "Field" && result.fields[1] === "Value";
  return {
    rows: result.rowCount,
    names: grid ? result.rows.map((row) => valueText(row.Field)) : result.fields,
    ...(grid
      ? { headers: Object.fromEntries(result.rows.map((row) => [valueText(row.Field), valueText(row.Value)])) }
      : {}),
    notices: (result.warnings ?? []).map((warning) => warning.message),
  };
}

function flatten(json: Record<string, unknown>): Record<string, string> {
  const flat: Record<string, string> = {};
  for (const [name, value] of Object.entries(json)) {
    if (name === "user_metadata" && value !== null && typeof value === "object")
      for (const [meta, values] of Object.entries(value as Record<string, unknown>))
        flat[`user_metadata.${meta}`] = Array.isArray(values) ? values.join(",") : valueText(values);
    else if (name === "tags" && value !== null && typeof value === "object")
      flat.tags = Object.entries(value as Record<string, string>)
        .sort(([a], [b]) => (a < b ? -1 : 1))
        .map(([tag, tagValue]) => `${tag}=${tagValue}`)
        .join("&");
    else flat[name] = value === null ? "null" : valueText(value);
  }
  return flat;
}

/** The Source tab of one object: the metadata part's fields, the preview part's form, the preview notes. */
async function source(p: ServedProvider, wire: Wire, bucket: string, key: string): Promise<S3Observed> {
  return withProvider(p, async () => {
    const before = wire.seen.length;
    const document = await p.readObjectSource([joinVirtualKey(bucket, key)], "object");
    const part = (id: string) => document.parts.find((candidate) => candidate.id === id);
    const metadata = part("metadata");
    if (metadata === undefined || "unavailable" in metadata)
      throw new Error(metadata === undefined ? "no metadata part" : metadata.unavailable);
    const headers = flatten(JSON.parse(metadata.text) as Record<string, unknown>);
    const preview = part("preview");
    if (preview !== undefined) {
      const said = "statement" in preview ? preview.unavailable : "unavailable";
      headers.preview = "unavailable" in preview ? said : preview.text.trim().slice(0, 64);
      if (!("unavailable" in preview)) {
        headers["preview-origin"] = preview.origin;
        headers["preview-language"] = preview.language;
      }
    }
    const gets = wire.seen
      .slice(before)
      .filter((request) => request.method === "GET" && request.headers.range !== undefined);
    const ranged = gets.find((request) => request.headers.range.startsWith("bytes=0-"));
    const suffix = gets.find((request) => request.headers.range.startsWith("bytes=-"));
    if (ranged?.status !== undefined) headers["range-status"] = String(ranged.status);
    if (suffix?.status !== undefined) headers["suffix-status"] = String(suffix.status);
    const notes = part("preview-notes");
    return {
      headers,
      notices:
        notes !== undefined && !("unavailable" in notes) ? notes.text.split("\n").filter((line) => line !== "") : [],
    };
  });
}

function queryValue(query: string, name: string): string | undefined {
  const pair = query.split("&").find((candidate) => candidate === name || candidate.startsWith(`${name}=`));
  return pair === undefined ? undefined : pair.slice(name.length + 1);
}

/** A step of a Test Connection on a plan. */
const testStep =
  (name: string, plan: S3ConnectionPlan, offsetMs = 0): S3StepFunction =>
  (run, wire) => {
    const connection = connectionOf(run, plan);
    return step(run, wire, name, { connection }, () => testConnection(provider(run, wire, connection, offsetMs)));
  };

/** A step of one console command as root on studio-demo's connection. */
const consoleStep =
  (name: string, command: string, plan: S3ConnectionPlan = { role: "root" }): S3StepFunction =>
  (run, wire) => {
    const connection = connectionOf(run, plan);
    return onConnected(run, wire, name, { connection, command }, (p) => consoleRun(p, command));
  };

const LINKS = { role: "root", sharingLinks: "allow" } as const satisfies S3ConnectionPlan;

const WRITER = { role: "root", writes: "allow", readOnly: false } as const satisfies S3ConnectionPlan;

/**
 * What one write command came to: its first notice up to the first full stop or colon, each version id written ID; or
 * how it was refused, where the sentence says that nothing was written or that the bucket is not empty. Any other
 * refusal is the step's.
 */
async function written(p: ServedProvider, command: string): Promise<string> {
  try {
    const { warnings = [] } = await p.query(command);
    const [notice = ""] = warnings.map(({ message }) => message);
    return (notice.split(/[.:](?:\s|$)/)[0] ?? "").replace(/version "[^"]+"/, "version ID");
  } catch (error) {
    const { message } = error as Error;
    if (message.endsWith("Nothing was written.")) return "refused, nothing written";
    if (message.includes("not empty")) return "refused, not empty";
    throw error;
  }
}

/** The rows of a read, or null where the server has no such object. */
async function rowsOrGone(p: ServedProvider, command: string): Promise<readonly Record<string, unknown>[] | null> {
  try {
    return (await p.query(command)).rows;
  } catch (error) {
    if (/^The server has no object|is a delete marker: the object was deleted\.$/.test((error as Error).message))
      return null;
    throw error;
  }
}

/** Whether `key` is there, by a HEAD of its own. */
const thereOrGone = async (p: ServedProvider, bucket: string, key: string): Promise<"there" | "gone"> =>
  (await rowsOrGone(p, `aws s3api head-object --bucket ${bucket} --key ${key}`)) === null ? "gone" : "there";

/** The versions and markers of exactly `key`, or null on a server that keeps none. */
async function versionIdsOf(p: ServedProvider, bucket: string, key: string): Promise<readonly string[] | null> {
  try {
    const { rows } = await p.query(`aws s3api list-object-versions --bucket ${bucket} --prefix ${key}`);
    return rows.filter((row) => row.Key === key).map((row) => valueText(row.VersionId));
  } catch (error) {
    if ((error as Error).message === S3_ERROR_SENTENCES.noVersions) return null;
    throw error;
  }
}

/** A step that writes under `WRITTEN` of `bucket` on the live server, and leaves none of `keys` whatever it did. */
const writeStep =
  (
    name: string,
    bucket: string,
    keys: readonly string[],
    body: (p: ServedProvider, run: S3RunContext) => Promise<readonly string[]>,
  ): S3StepFunction =>
  (run, wire) => {
    if (run.live === undefined) return needsLive("A row that writes");
    return onConnected(run, wire, name, { connection: connectionOf(run, WRITER) }, async (p) => {
      try {
        return { names: await body(p, run) };
      } finally {
        for (const key of keys) {
          // oxlint-disable-next-line no-await-in-loop -- one key after another, each read before what is left is deleted.
          const versions = bucket === "studio-versions" ? await versionIdsOf(p, bucket, key) : null;
          for (const id of versions ?? [])
            // oxlint-disable-next-line no-await-in-loop -- one version after another.
            await p.query(`aws s3api delete-object --bucket ${bucket} --key ${key} --version-id='${id}'`);
          // oxlint-disable-next-line no-await-in-loop -- what is left of the same key.
          if (versions === null && (await thereOrGone(p, bucket, key)) === "there")
            // oxlint-disable-next-line no-await-in-loop -- as above.
            await p.query(`aws s3api delete-object --bucket ${bucket} --key ${key}`);
        }
      }
    });
  };

/** A HEAD's fields but the time and the version, which a copy has of its own. */
async function copiedFields(p: ServedProvider, key: string): Promise<string> {
  const { headers = {} } = await consoleRun(p, `aws s3api head-object --bucket studio-demo --key ${key}`);
  return JSON.stringify(Object.entries(headers).filter(([name]) => name !== "LastModified" && name !== "VersionId"));
}

async function tagsOf(p: ServedProvider, key: string): Promise<string> {
  const { rows } = await p.query(`aws s3api get-object-tagging --bucket studio-demo --key ${key}`);
  return rows
    .map((row) => `${valueText(row.Key)}=${valueText(row.Value)}`)
    .sort()
    .join(",");
}

/** What a plain GET of the link the console makes to `key` answers: no key, no header of Studio's. */
async function openedLink(p: ServedProvider, key: string, options = "", afterMs = 0): Promise<Response> {
  const link = shellSpelling(`s3://studio-demo/${key}`);
  if (link === undefined) throw new Error(`no command line spells ${JSON.stringify(key)}`);
  const url = valueText((await p.query(`aws s3 presign ${link}${options}`)).rows[0]?.Url);
  await Bun.sleep(afterMs);
  return fetch(url);
}

/** One console step per setting read of `bucket`. */
const settingRunners = (bucket: string, role: S3Role): Record<string, S3StepFunction> =>
  Object.fromEntries(
    BUCKET_SETTINGS.map(({ step: name, command }) => [
      name,
      consoleStep(name, `aws s3api ${command} --bucket ${bucket}`, { role }),
    ]),
  );

/** What one part of a Source holds, as row A73 compares it. */
function partForm(part: ObjectSourcePart): string {
  if (!("unavailable" in part)) return part.language;
  return "statement" in part ? "stated" : "unavailable";
}

const previewStep = (name: string, key: string): S3StepFunction => consoleStep(name, `preview s3://studio-demo/${key}`);

/** A step of a Keys panel walk of one level as root. */
const walkStep =
  (name: string, pattern: string, plan: S3ConnectionPlan = { role: "root" }, maxPages = 20): S3StepFunction =>
  (run, wire) => {
    const connection = connectionOf(run, plan);
    const scan = { cursor: "0", pattern, count: 1000, level: true } as const;
    return step(run, wire, name, { connection, scan }, () =>
      withProvider(provider(run, wire, connection), (p) => walk(p, pattern, maxPages)),
    );
  };

const sourceStep =
  (name: string, key: string): S3StepFunction =>
  (run, wire) => {
    const connection = connectionOf(run, { role: "root" });
    return step(run, wire, name, { connection }, () =>
      source(provider(run, wire, connection), wire, "studio-demo", key),
    );
  };

/** A step of the Source of one key of studio-versions: its part ids, and what its versions part lists. */
const versionedSource =
  (name: string, key: string): S3StepFunction =>
  (run, wire) => {
    const connection = connectionOf(run, { role: "root" });
    return step(run, wire, name, { connection }, () =>
      withProvider(provider(run, wire, connection), async (p) => {
        const { parts } = await p.readObjectSource([joinVirtualKey("studio-versions", key)], "object");
        const headers: Record<string, string> = { parts: parts.map(({ id }) => id).join(",") };
        const last = parts.at(-1);
        if (last?.id === "versions" && !("unavailable" in last)) {
          const { versions } = JSON.parse(last.text) as { versions: { latest: boolean; delete_marker: boolean }[] };
          headers.versions = String(versions.length);
          headers.latest = versions.find(({ latest }) => latest)?.delete_marker ? "delete marker" : "version";
        } else if (last?.id === "metadata" && "unavailable" in last) throw new Error(last.unavailable);
        return { headers };
      }),
    );
  };

const sha256 = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

/**
 * An object saved as Studio saves one: its stat, then a range of the bound at a time to the size it stated, each hashed
 * as it comes. `afterFirst` runs once the first range is in; a changed answer ends the save.
 */
async function savedObject(
  p: ServedProvider,
  at: readonly string[],
  { version, afterFirst }: { readonly version?: string; readonly afterFirst?: () => Promise<void> } = {},
): Promise<{ readonly size: number; readonly ranges: number; readonly sha256: string; readonly changed: boolean }> {
  const stated = await p.statObjectContent(at, "object", version);
  if ("unavailable" in stated) throw new Error(stated.unavailable);
  const { revision, size } = stated;
  const hash = createHash("sha256");
  let ranges = 0;
  for (let offset = 0; offset < size; offset += CONTENT_CHUNK_MAX_BYTES) {
    const range = { path: at, kind: "object", revision, size, offset, length: CONTENT_CHUNK_MAX_BYTES };
    // oxlint-disable-next-line no-await-in-loop -- one range after another, as Studio reads them.
    const answer = await p.readObjectContent(range);
    if ("changed" in answer) return { size, ranges, sha256: hash.digest("hex"), changed: true };
    hash.update(answer.bytes);
    ranges += 1;
    // oxlint-disable-next-line no-await-in-loop -- once, between the first range and the second.
    if (offset === 0) await afterFirst?.();
  }
  return { size, ranges, sha256: hash.digest("hex"), changed: false };
}

/** A step over an object the row itself stores on the live server and removes. */
const liveObjectStep =
  (
    name: string,
    key: string,
    bytes: () => Uint8Array,
    body: (p: ServedProvider, object: LiveObject, stored: Uint8Array) => Promise<S3Observed>,
  ): S3StepFunction =>
  (run, wire) => {
    if (run.live === undefined) return needsLive("A row that stores its own object");
    const { port, region } = S3_TARGETS[run.target];
    const connection = connectionOf(run, { role: "root" });
    return onConnected(run, wire, name, { connection }, async (p) => {
      const stored = bytes();
      return withLiveObject({ port, region, root: run.principals.root }, key, stored, (object) =>
        body(p, object, stored),
      );
    });
  };

/** Row A91: what `change` does to the object between its first range and its second. */
const changedStep = (name: string, change: (object: LiveObject) => Promise<void>): S3StepFunction =>
  liveObjectStep(
    name,
    `changed-${name}`,
    () => liveBytes(4 * MIB + 1, 1),
    async (p, object) => {
      const { ranges, changed } = await savedObject(p, object.path, { afterFirst: () => change(object) });
      return { headers: { ranges: String(ranges), then: changed ? "changed" : "saved" } };
    },
  );

/** The parts of `bytes` as Studio's host cuts them. */
const partsOf = (bytes: Uint8Array): readonly Uint8Array[] =>
  Array.from({ length: Math.ceil(bytes.length / UPLOAD_PART_BYTES) }, (_, at) =>
    bytes.subarray(at * UPLOAD_PART_BYTES, (at + 1) * UPLOAD_PART_BYTES),
  );

/**
 * A file put as Studio puts one: a look, then the whole of it, or over `UPLOAD_PART_BYTES` a begin, one part after
 * another and a finish. An upload that is not finished is aborted, as the host does. `sent` is how it ended.
 */
async function sentFile(
  p: ServedProvider,
  path: readonly string[],
  bytes: Uint8Array,
): Promise<{ readonly sent: string; readonly parts: number }> {
  const at = { path, kind: "object" } as const;
  const mediaType = "text/x-live";
  const looked = await p.uploadObject({ action: "look", ...at });
  if ("refused" in looked) throw new Error(looked.refused);
  const { there } = looked;
  const expected: UploadExpected =
    there === null ? { state: "absent" } : { state: "revision", revision: there.revision };
  const ended = (answer: object) => ("unconfirmed" in answer ? String(answer.unconfirmed) : "changed");
  if (bytes.length <= UPLOAD_PART_BYTES) {
    const answer = await p.uploadObject({ action: "whole", ...at, expected, mediaType, bytes });
    return { sent: "size" in answer ? "stored" : ended(answer), parts: 0 };
  }
  const size = bytes.length;
  const begun = await p.uploadObject({ action: "begin", ...at, expected, mediaType, size });
  if (!("upload" in begun)) return { sent: "changed", parts: 0 };
  const { upload } = begun;
  let stored = false;
  try {
    const receipts: string[] = [];
    for (const part of partsOf(bytes)) {
      const number = receipts.length + 1;
      // oxlint-disable-next-line no-await-in-loop -- one part after another, as Studio sends them.
      const answer = await p.uploadObject({ action: "part", ...at, upload, size, number, bytes: part });
      receipts.push(answer.receipt);
    }
    const answer = await p.uploadObject({ action: "finish", ...at, upload, expected, size, receipts });
    stored = "size" in answer;
    return { sent: stored ? "stored" : ended(answer), parts: receipts.length };
  } finally {
    if (!stored) await p.uploadObject({ action: "abort", ...at, upload });
  }
}

/** Removes what a step put under `key` of studio-demo, whatever the step did. */
async function removedAfter<T>(p: ServedProvider, key: string, body: () => Promise<T>): Promise<T> {
  try {
    return await body();
  } finally {
    if ((await thereOrGone(p, "studio-demo", key)) === "there")
      await p.query(`aws s3api delete-object --bucket studio-demo --key ${key}`);
  }
}

/** A row A93 step: a file of `size` bytes, read back as Studio saves an object. */
const putStep =
  (name: string, size: number): S3StepFunction =>
  (run, wire) => {
    if (run.live === undefined) return needsLive("A row that writes");
    return onConnected(run, wire, name, { connection: connectionOf(run, WRITER) }, (p) => {
      const key = `${WRITTEN}/size-${size}`;
      const path = [`studio-demo/${key}`];
      return removedAfter(p, key, async () => {
        const file = liveBytes(size, 196);
        const { sent, parts } = await sentFile(p, path, file);
        const saved = await savedObject(p, path);
        const { headers: head = {} } = await consoleRun(p, `aws s3api head-object --bucket studio-demo --key ${key}`);
        return {
          headers: {
            sent,
            bytes: String(saved.size),
            parts: String(parts),
            type: head.ContentType ?? "none",
            "SHA-256": saved.sha256 === sha256(file) ? "the file's" : saved.sha256,
          },
        };
      });
    });
  };

/** `wire`, with `act` run once, right before the first request that makes an object is sent. */
function beforeTheWrite(wire: Wire, act: () => Promise<void>): Wire {
  let acted = false;
  return {
    ...wire,
    createTransport: (options) => {
      const inner = wire.createTransport(options);
      return {
        async request(request) {
          const { method, target } = request;
          const makes =
            target.query === "" ? method === "PUT" : method === "POST" && target.query.startsWith("uploadId=");
          if (makes && !acted) {
            acted = true;
            await act();
          }
          return inner.request(request);
        },
        close: () => inner.close(),
      };
    },
  };
}

/** A row A94 step: another writer's own bytes under the name between the package's last look and its write. */
const raceStep =
  ({ step: name, sent: way, other }: (typeof RACES)[number]): S3StepFunction =>
  (run, wire) => {
    if (run.live === undefined) return needsLive("A row that writes");
    const { port, region } = S3_TARGETS[run.target];
    const theirs = liveBytes(1000, 2);
    let act = () => Promise.resolve();
    const raced = beforeTheWrite(wire, () => act());
    return onConnected(run, raced, name, { connection: connectionOf(run, WRITER) }, (p) =>
      withLiveObject(
        { port, region, root: run.principals.root },
        `${WRITTEN}-race`,
        liveBytes(1000, 1),
        async (object) => {
          if (other === "made") await object.remove();
          act = () => object.put(theirs);
          const file = liveBytes(way === "whole" ? 2000 : UPLOAD_PART_BYTES + 1, 3);
          const sent = await sentFile(p, object.path, file).then(
            (ended) => ended.sent,
            (error: Error) => {
              if (error.message.startsWith("The server no longer holds this upload ")) return "the upload is gone";
              throw error;
            },
          );
          const { sha256: there } = await savedObject(p, object.path);
          const whose = new Map([
            [sha256(theirs), "the other writer's"],
            [sha256(file), "the file's"],
          ]);
          return { names: [sent, whose.get(there) ?? there] };
        },
      ),
    );
  };

/** `wire`, with one byte of every part changed after the package handed it over. */
const changingParts = (wire: Wire): Wire => ({
  ...wire,
  createTransport: (options) => {
    const inner = wire.createTransport(options);
    return {
      request(request) {
        const { body, target } = request;
        if (body === undefined || !target.query.startsWith("partNumber=")) return inner.request(request);
        const bytes = Uint8Array.from(body.bytes);
        bytes[0] = (bytes[0] ?? 0) ^ 1;
        return inner.request({ ...request, body: { ...body, bytes } });
      },
      close: () => inner.close(),
    };
  },
});

/** The SHA-256 of the checksums of `file`'s parts, which a server keeps of an upload finished by them. */
function checksumOfParts(file: Uint8Array): string {
  const all = createHash("sha256");
  for (const part of partsOf(file)) all.update(createHash("sha256").update(part).digest());
  return all.digest("base64");
}

/** How many unfinished uploads studio-demo holds; Silo and MinIO list none under a prefix that is not a whole key. */
async function unfinished(p: ServedProvider): Promise<string> {
  const { rows } = await p.query("aws s3api list-multipart-uploads --bucket studio-demo");
  return `${rows.length} unfinished`;
}

/** A row A95 step: an upload of two parts, begun, and what `body` does with it. */
const abortStep = (
  name: string,
  body: (
    p: ServedProvider,
    abort: () => Promise<string>,
    part: () => Promise<unknown>,
    key: string,
  ) => Promise<readonly string[]>,
): S3StepFunction =>
  writeStep(name, "studio-demo", [], async (p) => {
    const key = `${WRITTEN}/given-up.bin`;
    const at = { path: [`studio-demo/${key}`], kind: "object" } as const;
    const size = UPLOAD_PART_BYTES + 1;
    const begun = await p.uploadObject({
      action: "begin",
      ...at,
      expected: { state: "absent" },
      mediaType: null,
      size,
    });
    if (!("upload" in begun)) return ["changed"];
    const { upload } = begun;
    const bytes = liveBytes(UPLOAD_PART_BYTES, 4);
    const abort = async () =>
      (await p.uploadObject({ action: "abort", ...at, upload })).aborted ? "aborted" : "not aborted";
    return body(p, abort, () => p.uploadObject({ action: "part", ...at, upload, size, number: 1, bytes }), key);
  });

/** Row A98's file put under `key` in two parts: how it ended, its bytes read back, and the checksum the server keeps. */
async function checkedFile(
  p: ServedProvider,
  server: LiveServer,
  bucket: string,
  key: string,
): Promise<Readonly<Record<string, string>>> {
  const file = liveBytes(8 * MIB + 1, 6);
  const path = [`${bucket}/${key}`];
  const { sent, parts } = await sentFile(p, path, file);
  const saved = await savedObject(p, path);
  const kept = await keptChecksum(server, bucket, key);
  return {
    sent,
    parts: String(parts),
    "SHA-256": saved.sha256 === sha256(file) ? "the file's" : saved.sha256,
    kept: kept.replace(checksumOfParts(file), "of both parts").replace(new RegExp(`-${parts}$`), ", and their count"),
  };
}

/** A step of one action that is refused: a look answers its sentence, and every other action raises it. */
const refusedUploadStep =
  (name: string, plan: S3ConnectionPlan, request: UploadRequest): S3StepFunction =>
  (run, wire) =>
    onConnected(run, wire, name, { connection: connectionOf(run, plan) }, async (p) => {
      const answer = await p.uploadObject(request);
      if ("refused" in answer) throw new Error(answer.refused);
      return { names: Object.keys(answer) };
    });

/** The rows that are rules over every request a run sent, each answering the requests that break it. */
export function wireViolations(
  row: "A26" | "A27" | "A33" | "A45" | "A52" | "A53" | "A54",
  requests: readonly S3RecordedRequest[],
): string[] {
  const at = (request: S3RecordedRequest) =>
    `${request.method} ${request.path}${request.query === "" ? "" : `?${request.query}`}`;
  return requests
    .filter((request) => {
      const names = request.query === "" ? [] : request.query.split("&").map((pair) => pair.split("=")[0]);
      switch (row) {
        case "A26": {
          const maxKeys = queryValue(request.query, "max-keys");
          return maxKeys !== undefined && (Number(maxKeys) < 1 || Number(maxKeys) > 1000);
        }
        case "A27":
          return names.includes("start-after");
        case "A33":
          return (request.headers.range ?? "").includes(",");
        case "A45":
          return names.includes("attributes");
        case "A52":
          return request.method !== "GET" && request.method !== "HEAD" && !request.path.includes(WRITTEN);
        case "A53":
          return (
            request.authorization !== null &&
            Object.keys(request.headers).some(
              (name) => name.startsWith("x-amz-") && !request.authorization?.signedHeaders.includes(name),
            )
          );
        case "A54":
          return request.authorization !== null && request.headers["x-amz-content-sha256"] === undefined;
      }
    })
    .map(at);
}

const wireStep =
  (row: Parameters<typeof wireViolations>[0], name = "run"): S3StepFunction =>
  (run, wire) => {
    const connection = connectionOf(run, { role: "root" });
    return step(run, wire, name, { connection }, async () => ({ rows: wireViolations(row, run.recorded()).length }));
  };

const DOT_ENTRIES = new Set([
  "studio-demo/sp/./",
  "studio-demo/sp/double/",
  "studio-demo/sp/x/",
  ...[...DOT_KEYS].map((key) => `studio-demo/${key}`),
]);

/** The server's continuation token inside a Keys panel cursor, written s3c:1:<base64url JSON> with the token under "t". */
function serverToken(cursor: string): string {
  const payload = JSON.parse(Buffer.from(cursor.slice("s3c:1:".length), "base64url").toString("utf8")) as {
    t?: string;
  };
  if (payload.t === undefined) throw new Error("the cursor holds no server token");
  return payload.t;
}

const needsLive = (row: string) => {
  throw new Error(`${row} runs only in tests/live/s3-live-check.ts, which gives the run its live context`);
};

/**
 * A55's steps. The link-local hosts are Studio's host checks, so no live run or replay runs them (`applicableSteps`):
 * their runners open the record alone, Connect without TLS ticked so the plaintext rule admits the host, which is how
 * the replay shows the record does not give the refusal a capture recorded for them. The two numeric spellings are the
 * package's own refusal.
 */
function linkLocalSteps(): Record<string, S3StepFunction> {
  const steps: Record<string, S3StepFunction> = {};
  for (const host of LINK_LOCAL_HOSTS)
    for (const setting of ["unset", "false"] as const)
      steps[`${host} ${setting}`] = testStep(`${host} ${setting}`, { role: "root", host, allowInsecureAuth: true });
  for (const host of NUMERIC_HOSTS) steps[host] = testStep(host, { role: "root", host });
  return steps;
}

function commandSteps(commands: Readonly<Record<string, string>>): Record<string, S3StepFunction> {
  return Object.fromEntries(Object.entries(commands).map(([name, command]) => [name, consoleStep(name, command)]));
}

/** Every step of every row, by row id and step name. A row's steps run in the order its cell lists them. */
export const S3_RUNNERS: Readonly<Record<string, Readonly<Record<string, S3StepFunction>>>> = {
  A1: { test: testStep("test", { role: "root" }) },
  A2: {
    test: (run, wire) => {
      const connection = connectionOf(run, { role: "root", pin: "studio-demo" });
      return step(run, wire, "test", { connection }, async () => {
        const before = wire.seen.length;
        await testConnection(provider(run, wire, connection));
        const sent = wire.seen.slice(before);
        const first = sent[0];
        const value = (name: string) => decodeURIComponent(queryValue(first?.query ?? "", name) ?? "");
        return {
          headers: {
            requests: String(sent.length),
            method: [...new Set(sent.map((request) => request.method))].join(","),
            "same probe": sent.every((request) => request.path === first?.path && request.query === first?.query)
              ? "yes"
              : "no",
            "max-keys": value("max-keys"),
            delimiter: value("delimiter"),
            "encoding-type": value("encoding-type"),
          },
        };
      });
    },
  },
  A3: { test: testStep("test", { role: "root", pin: "no-such-bucket" }) },
  A4: { test: testStep("test", { role: "root", secret: "wrong-secret-for-row-a4" }) },
  A4p: { test: testStep("test", { role: "root", pin: "studio-demo", secret: "wrong-secret-for-row-a4" }) },
  A5: { test: testStep("test", { role: "root", accessKeyId: "GKffffffffffffffffffffffff" }) },
  A6: { browse: walkStep("browse", "studio-demo/", { role: "root", region: "us-east-1" }, 1) },
  A7: { browse: walkStep("browse", "studio-demo/", { role: "root", region: "not-a-region" }, 1) },
  A8: {
    ahead: testStep("ahead", { role: "root" }, 1_200_000),
    behind: testStep("behind", { role: "root" }, -90_000_000),
  },
  A9: {
    anonymous: (run, wire) => {
      if (run.live === undefined) return needsLive("A9");
      const undo = run.live.setAmbientCredentials();
      return testStep("anonymous", { role: "root", anonymous: true })(run, wire).finally(undo);
    },
    unsigned: (run, wire) => {
      if (run.live === undefined) return needsLive("A9");
      const live = run.live;
      const connection = connectionOf(run, { role: "root", anonymous: true });
      return step(run, wire, "unsigned", { connection }, async () => ({
        headers: {
          authorization: wire.signs === 0 ? "absent" : "present",
          "x-amz-headers": String(
            wire.seen.reduce(
              (count, request) =>
                count + Object.keys(request.headers).filter((name) => name.startsWith("x-amz-")).length,
              0,
            ),
          ),
          canary: String(live.canaryConnections()),
        },
      }));
    },
  },
  A10: {
    "studio-demo": testStep("studio-demo", { role: "scoped", pin: "studio-demo" }),
    "no-such-bucket": testStep("no-such-bucket", { role: "scoped", pin: "no-such-bucket" }),
  },
  A11: {
    list: (run, wire) => {
      const connection = connectionOf(run, { role: "getonly" });
      return step(run, wire, "list", { connection }, () => bucketNames(provider(run, wire, connection)));
    },
    open: walkStep("open", "studio-demo/", { role: "getonly" }, 1),
    head: consoleStep("head", "aws s3api head-object --bucket studio-demo --key data/table.csv", { role: "getonly" }),
    pinned: testStep("pinned", { role: "getonly", pin: "studio-demo" }),
  },
  A12: {
    scoped: (run, wire) => {
      const connection = connectionOf(run, { role: "scoped" });
      return step(run, wire, "scoped", { connection }, () => bucketNames(provider(run, wire, connection)));
    },
    none: (run, wire) => {
      const connection = connectionOf(run, { role: "getonly" });
      return step(run, wire, "none", { connection }, () => bucketNames(provider(run, wire, connection)));
    },
  },
  A55: linkLocalSteps(),
  // A host check: the record alone, which admits a loopback host whatever DB_HTTP_BLOCK_PRIVATE_HOSTS says.
  A55b: { blocked: testStep("blocked", { role: "root" }) },
  A56: {
    "no-consent": (run, wire) =>
      run.live === undefined
        ? needsLive("A56")
        : testStep("no-consent", { role: "root", host: run.live.nonLoopbackIPv4 })(run, wire),
    consent: (run, wire) =>
      run.live === undefined
        ? needsLive("A56")
        : testStep("consent", { role: "root", host: run.live.nonLoopbackIPv4, allowInsecureAuth: true })(run, wire),
  },
  A67: {
    unpinned: testStep("unpinned", { role: "root", host: "localhost" }),
    pinned: testStep("pinned", { role: "root", host: "localhost", pin: "studio-demo" }),
  },
  A13: {
    list: (run, wire) => {
      const connection = connectionOf(run, { role: "root" });
      return step(run, wire, "list", { connection }, () => bucketNames(provider(run, wire, connection)));
    },
  },
  A14: { level: walkStep("level", "studio-demo/") },
  A15: { level: walkStep("level", "studio-demo/dir/") },
  A16: { level: walkStep("level", "studio-demo/keys/dirmarker/"), open: sourceStep("open", "keys/dirmarker/") },
  A17: {
    list: walkStep("list", "studio-demo/sp/"),
    open: (run, wire) => {
      const connection = connectionOf(run, { role: "root" });
      const keys = storedSpecialKeys(S3_TARGETS[run.target].server, "all").map((name) =>
        name.slice("studio-demo/".length),
      );
      return step(run, wire, "open", { connection }, async () => {
        // oxlint-disable-next-line no-await-in-loop -- one key at a time, so each Source tab's exchanges are its own.
        for (const key of keys) await source(provider(run, wire, connection), wire, "studio-demo", key);
        return { rows: keys.length };
      });
    },
  },
  A17b: {
    keys: walkStep("keys", "studio-demo/sp/with space"),
    console: (run, wire) => {
      const command = "aws s3api list-objects-v2 --bucket studio-demo --prefix 'sp/*'";
      const connection = connectionOf(run, { role: "root" });
      return step(run, wire, "console", { connection, command }, async () => {
        const before = wire.seen.length;
        await withProvider(provider(run, wire, connection), (p) => consoleRun(p, command));
        // The listing, not the connect probe that precedes it.
        const listing = wire.seen.slice(before).find((request) => queryValue(request.query, "list-type") === "2");
        return { headers: { prefix: queryValue(listing?.query ?? "", "prefix") ?? "" } };
      });
    },
  },
  A18: {
    tab: (run, wire) => {
      const connection = connectionOf(run, { role: "root" });
      return step(run, wire, "tab", { connection }, async () => {
        const listed = await withProvider(provider(run, wire, connection), (p) => walk(p, "studio-demo/sp/"));
        await source(provider(run, wire, connection), wire, "studio-demo", "sp/tab\tchar.txt");
        return { names: listed.names };
      });
    },
    control: (run, wire) => {
      const connection = connectionOf(run, { role: "root" });
      return step(run, wire, "control", { connection }, async () => {
        const listed = await withProvider(provider(run, wire, connection), (p) => walk(p, "studio-demo/ctl/"));
        await source(provider(run, wire, connection), wire, "studio-demo", "ctl/x\u0001y.txt");
        return { names: listed.names };
      });
    },
  },
  A19: {
    list: (run, wire) => {
      const connection = connectionOf(run, { role: "root" });
      return step(run, wire, "list", { connection }, async () => {
        const listed = await withProvider(provider(run, wire, connection), (p) => walk(p, "studio-demo/sp/"));
        return { rows: (listed.names ?? []).filter((name) => DOT_ENTRIES.has(name)).length };
      });
    },
    open: (run, wire) => {
      const connection = connectionOf(run, { role: "root" });
      const keys = storedDotKeys(S3_TARGETS[run.target].server);
      return step(run, wire, "open", { connection }, async () => {
        // oxlint-disable-next-line no-await-in-loop -- one key at a time, so each Source tab's exchanges are its own.
        for (const key of keys) await source(provider(run, wire, connection), wire, "studio-demo", key);
        return { rows: keys.length };
      });
    },
  },
  A20: { head: consoleStep("head", "aws s3api head-object --bucket studio-demo --key /x") },
  A21: { level: walkStep("level", "studio-bulk/many/") },
  A22: { level: walkStep("level", "studio-bulk/folders/") },
  A23: { level: walkStep("level", "studio-bulk/mixed/") },
  A23b: {
    level: walkStep("level", "studio-versions/ver/"),
    deleted: (run, wire) => {
      const connection = connectionOf(run, { role: "root" });
      return step(run, wire, "deleted", { connection }, async () => {
        const listed = await withProvider(provider(run, wire, connection), (p) => walk(p, "studio-versions/ver/"));
        return { rows: (listed.names ?? []).filter((name) => name === "studio-versions/ver/deleted.txt").length };
      });
    },
  },
  A24: Object.fromEntries(
    (
      [
        ["spelling", "s3c:2:abc"],
        ["long", `s3c:1:${"A".repeat(16_385)}`],
        ["shape", `s3c:1:${Buffer.from(JSON.stringify({ x: 1 })).toString("base64url")}`],
      ] as const
    ).map(([name, cursor]): [string, S3StepFunction] => [
      name,
      (run, wire) => {
        const connection = connectionOf(run, { role: "root" });
        const scan = { cursor, pattern: "studio-bulk/many/", count: 1000, level: true } as const;
        return onConnected(run, wire, name, { connection, scan }, async (p) => ({
          rows: (await p.scanKeysPage(scan)).keys.length,
        }));
      },
    ]),
  ),
  A24b: {
    handover: (run, wire) => {
      const connection = connectionOf(run, { role: "root" });
      const level = { pattern: "studio-bulk/folders/", count: 1000 } as const;
      return step(run, wire, "handover", { connection }, async () => {
        const first = await withProvider(provider(run, wire, connection), (p) =>
          p.scanKeysPage({ cursor: "0", ...level, level: true }),
        );
        const firstDefect = levelPageDefect(level.pattern, level.count, first);
        if (firstDefect !== undefined) throw new Error(firstDefect);
        const second = await withProvider(provider(run, wire, connection), (p) =>
          p.scanKeysPage({ cursor: first.cursor, ...level, level: true }),
        );
        const secondDefect = levelPageDefect(level.pattern, level.count, second);
        if (secondDefect !== undefined) throw new Error(secondDefect);
        const names = [...(first.prefixes ?? []), ...first.keys, ...(second.prefixes ?? []), ...second.keys];
        return {
          pages: [
            (first.prefixes ?? []).length + first.keys.length,
            (second.prefixes ?? []).length + second.keys.length,
          ],
          repeats: names.length - new Set(names).size,
        };
      });
    },
  },
  A25: Object.fromEntries(
    (
      [
        ["bucket", "studio-scoped/"],
        ["prefix", "studio-demo/data/"],
      ] as const
    ).map(([name, pattern]): [string, S3StepFunction] => [
      name,
      async (run, wire) => {
        const connection = connectionOf(run, { role: "root" });
        const cursor = (await withProvider(provider(run, wire, connection), (p) => walk(p, "studio-demo/", 1, 1)))
          .cursor;
        const scan = { cursor, pattern, count: 1, level: true } as const;
        return onConnected(run, wire, name, { connection, scan }, async (p) => ({
          rows: (await p.scanKeysPage(scan)).keys.length,
        }));
      },
    ]),
  ),
  A26: { run: wireStep("A26") },
  A27: { run: wireStep("A27") },
  A28: { tagged: sourceStep("tagged", "meta/tagged.txt"), multipart: sourceStep("multipart", "data/multipart.bin") },
  A29: {
    run: (run, wire) => {
      const connection = connectionOf(run, { role: "root" });
      return step(run, wire, "run", { connection }, async () => {
        const before = wire.seen.length;
        await withProvider(provider(run, wire, connection), (p) => walk(p, "studio-demo/a/"));
        return { rows: wire.seen.slice(before).filter((request) => request.method === "HEAD").length };
      });
    },
  },
  A30: { source: sourceStep("source", "data/one-mib.bin") },
  A31: { source: sourceStep("source", "parquet/fx-zstd.parquet") },
  A32: { source: sourceStep("source", "data/empty.txt") },
  A33: { run: wireStep("A33") },
  A35: { preview: previewStep("preview", "data/rows.ndjson.gz") },
  A35b: {
    preview: previewStep("preview", "data/bomb.ndjson.gz"),
    gets: (run, wire) => {
      const command = "preview s3://studio-demo/data/bomb.ndjson.gz";
      const connection = connectionOf(run, { role: "root" });
      return step(run, wire, "gets", { connection, command }, async () => {
        const before = wire.seen.length;
        await withProvider(provider(run, wire, connection), (p) => consoleRun(p, command));
        // The object's own GETs, not the connect probe that precedes them.
        return {
          rows: wire.seen
            .slice(before)
            .filter((request) => request.method === "GET" && request.path === "/studio-demo/data/bomb.ndjson.gz")
            .length,
        };
      });
    },
  },
  A36: { preview: previewStep("preview", "data/rows.ndjson") },
  A37: {
    csv: previewStep("csv", "data/table.csv"),
    tsv: previewStep("tsv", "data/table.tsv"),
    json: previewStep("json", "data/doc.json"),
    "truncated-json": previewStep("truncated-json", "data/truncated.json"),
    "partial-ndjson": previewStep("partial-ndjson", "data/rows-partial.ndjson"),
    "utf8-boundary": previewStep("utf8-boundary", "data/utf8-boundary.txt"),
  },
  A38: {
    ...Object.fromEntries(CODECS.map((codec) => [codec, previewStep(codec, `parquet/fx-${codec}.parquet`)])),
    "two-groups": previewStep("two-groups", "parquet/fx-two-groups.parquet"),
    empty: previewStep("empty", "parquet/fx-empty.parquet"),
  },
  A39: {
    narrow: previewStep("narrow", "parquet/large/narrow-zstd.parquet"),
    wide: previewStep("wide", "parquet/large/wide-zstd.parquet"),
  },
  A40: {
    preview: previewStep("preview", "parquet/bigcells-zstd.parquet"),
    wire: (run, wire) => {
      const command = "preview s3://studio-demo/parquet/bigcells-zstd.parquet";
      const connection = connectionOf(run, { role: "root" });
      return step(run, wire, "wire", { connection, command }, async () => {
        const before = wire.seen.length;
        await withProvider(provider(run, wire, connection), (p) => consoleRun(p, command));
        const large = wire.seen.slice(before).filter((request) => {
          const range = /^bytes=(\d+)-(\d+)$/.exec(request.headers.range ?? "");
          return range !== null && Number(range[2]) - Number(range[1]) + 1 >= 1_000_000;
        });
        return { rows: large.length };
      });
    },
  },
  A41: {
    "not-parquet": previewStep("not-parquet", "parquet/not-parquet.parquet"),
    truncated: previewStep("truncated", "parquet/truncated.parquet"),
  },
  A42: { source: sourceStep("source", "data/noext") },
  A45: { run: wireStep("A45") },
  A43: { console: consoleStep("console", "aws s3api list-object-versions --bucket studio-versions --prefix ver/") },
  A74: {
    each: (run, wire) => {
      const command = "aws s3api list-object-versions --bucket studio-versions --prefix hist/state";
      const connection = connectionOf(run, { role: "root" });
      return onConnected(run, wire, "each", { connection, command }, async (p) => {
        const texts: string[] = [];
        for (const row of (await p.query(command)).rows.filter(({ Key }) => Key === "hist/state")) {
          const preview = `preview s3://studio-versions/hist/state --version-id='${valueText(row.VersionId)}'`;
          // oxlint-disable-next-line no-await-in-loop -- one version after another, so the capture's order is the listing's.
          texts.push(valueText((await p.query(preview)).rows[0]?.text));
        }
        return { rows: texts.length, names: texts };
      });
    },
    source: versionedSource("source", "hist/state"),
    deleted: versionedSource("deleted", "hist/gone"),
    suspended: versionedSource("suspended", "hist/suspended"),
    missing: consoleStep(
      "missing",
      `preview s3://${MISSING_VERSION.bucket}/${MISSING_VERSION.key} --version-id ${MISSING_VERSION.versionId}`,
    ),
  },
  A90: Object.fromEntries(
    SAVED_SIZES.map(({ step: name, size }) => [
      name,
      liveObjectStep(
        name,
        `size-${size}`,
        () => liveBytes(size, 154),
        async (p, object, stored) => {
          const saved = await savedObject(p, object.path);
          return {
            headers: {
              bytes: String(saved.size),
              ranges: String(saved.ranges),
              "SHA-256": saved.sha256 === sha256(stored) ? "the stored bytes'" : saved.sha256,
            },
          };
        },
      ),
    ]),
  ),
  A91: {
    replaced: changedStep("replaced", (object) => object.put(liveBytes(4 * MIB + 1, 2))),
    deleted: changedStep("deleted", (object) => object.remove()),
  },
  A92: {
    each: (run, wire) => {
      const command = "aws s3api list-object-versions --bucket studio-versions --prefix hist/state";
      const connection = connectionOf(run, { role: "root" });
      return onConnected(run, wire, "each", { connection, command }, async (p) => {
        const texts = ["state 4", "state 3", "state 2", "state 1"];
        const names: string[] = [];
        for (const row of (await p.query(command)).rows.filter(({ Key }) => Key === "hist/state")) {
          const version = valueText(row.VersionId);
          // oxlint-disable-next-line no-await-in-loop -- one version after another, in the listing's order.
          const saved = await savedObject(p, ["studio-versions/hist/state"], { version });
          names.push(texts.find((text) => sha256(Buffer.from(`${text}\n`)) === saved.sha256) ?? saved.sha256);
        }
        return { rows: names.length, names };
      });
    },
    superseded: (run, wire) => {
      const command = "aws s3api list-object-versions --bucket studio-versions --prefix hist/state";
      const connection = connectionOf(run, { role: "root" });
      return onConnected(run, wire, "superseded", { connection, command }, async (p) => {
        const rows = (await p.query(command)).rows.filter(({ Key }) => Key === "hist/state");
        const revision = `etag:${valueText(rows[1]?.ETag).replaceAll('"', "")}`;
        const size = Number(valueText(rows[1]?.Size));
        const range = { path: ["studio-versions/hist/state"], kind: "object", revision, size, offset: 0, length: size };
        return { names: ["changed" in (await p.readObjectContent(range)) ? "changed" : "read"] };
      });
    },
    gzip: (run, wire) => {
      const connection = connectionOf(run, { role: "root" });
      return onConnected(run, wire, "gzip", { connection }, async (p) => {
        const stored = readFileSync(path.join(ROOT, "providers/s3/tests/fixtures/s3/preview/rows.ndjson.gz"));
        const saved = await savedObject(p, ["studio-demo/data/rows.ndjson.gz"]);
        return { headers: { "SHA-256": saved.sha256 === sha256(stored) ? "the stored bytes'" : saved.sha256 } };
      });
    },
    getonly: (run, wire) => {
      const connection = connectionOf(run, { role: "getonly" });
      return onConnected(run, wire, "getonly", { connection }, async (p) => {
        const saved = await savedObject(p, ["studio-versions/hist/state"]);
        return { names: [saved.sha256 === sha256(Buffer.from("state 4\n")) ? "state 4" : saved.sha256] };
      });
    },
  },
  A93: Object.fromEntries(PUT_SIZES.map(({ step: name, size }) => [name, putStep(name, size)])),
  A94: Object.fromEntries(RACES.map((race) => [race.step, raceStep(race)])),
  A95: {
    "after a part": abortStep("after a part", async (p, abort, part, key) => {
      await part();
      return [
        await unfinished(p),
        await abort(),
        await unfinished(p),
        await thereOrGone(p, "studio-demo", key),
        await abort(),
      ];
    }),
    "during a part": abortStep("during a part", async (p, abort, part, key) => {
      // Garage takes the part and keeps none of it; the others refuse it.
      const [, aborted] = await Promise.all([part().catch(() => undefined), abort()]);
      return [aborted, await unfinished(p), await thereOrGone(p, "studio-demo", key)];
    }),
  },
  A96: Object.fromEntries(
    Object.entries(HELD_CONNECTIONS).flatMap(([held, plan]) =>
      Object.entries(HELD_UPLOADS).map(([action, request]) => {
        const name = `${action}, ${held}`;
        return [name, refusedUploadStep(name, plan, request)];
      }),
    ),
  ),
  A97: {
    inside: (run, wire) => {
      if (run.live === undefined) return needsLive("A row that writes");
      const connection = connectionOf(run, { ...WRITER, pin: UPLOAD_PIN });
      return onConnected(run, wire, "inside", { connection }, (p) => {
        const key = `${WRITTEN}/pinned.bin`;
        return removedAfter(p, key, async () => ({
          names: [(await sentFile(p, [`${UPLOAD_PIN}/${key}`], liveBytes(10, 5))).sent],
        }));
      });
    },
    ...Object.fromEntries(
      Object.entries(uploadRequests(PAST_THE_PIN)).map(([action, request]) => [
        action,
        refusedUploadStep(action, { ...WRITER, pin: UPLOAD_PIN }, request),
      ]),
    ),
  },
  A98: {
    "no retention": (run, wire) => {
      if (run.live === undefined) return needsLive("A row that writes");
      const { port, region } = S3_TARGETS[run.target];
      const server = { port, region, root: run.principals.root };
      const key = `${WRITTEN}/checked.bin`;
      return onConnected(run, wire, "no retention", { connection: connectionOf(run, WRITER) }, (p) =>
        removedAfter(p, key, async () => ({ headers: await checkedFile(p, server, "studio-demo", key) })),
      );
    },
    "a part changed on its way": (run, wire) => {
      if (run.live === undefined) return needsLive("A row that writes");
      const plan = { connection: connectionOf(run, WRITER) };
      return onConnected(run, changingParts(wire), "a part changed on its way", plan, async (p) => {
        const key = `${WRITTEN}/changed.bin`;
        const sent = await sentFile(p, [`studio-demo/${key}`], liveBytes(8 * MIB + 1, 7)).then(
          (ended) => ended.sent,
          (error: Error) => {
            if (error.message.includes(": the bytes did not arrive as they were sent (")) return "not as sent";
            throw error;
          },
        );
        return { names: [sent, await unfinished(p), await thereOrGone(p, "studio-demo", key)] };
      });
    },
    "in parts": (run, wire) => {
      if (run.live === undefined) return needsLive("A row that writes");
      const { port, region } = S3_TARGETS[run.target];
      const server = { port, region, root: run.principals.root };
      return onConnected(run, wire, "in parts", { connection: connectionOf(run, WRITER) }, (p) =>
        withRetentionBucket(server, RETENTION_BUCKET, async () => {
          const headers = await checkedFile(p, server, RETENTION_BUCKET, "held.bin");
          return { headers: { ...headers, held: await retentionMode(server, RETENTION_BUCKET, "held.bin") } };
        }),
      );
    },
  },
  A75: {
    each: (run, wire) => {
      const command = "aws s3api list-multipart-uploads --bucket studio-versions";
      const connection = connectionOf(run, { role: "root" });
      return onConnected(run, wire, "each", { connection, command }, async (p) => {
        const names: string[] = [];
        for (const row of (await p.query(command)).rows) {
          const key = valueText(row.Key);
          const parts = `aws s3api list-parts --bucket studio-versions --key '${key}' --upload-id '${valueText(row.UploadId)}'`;
          // oxlint-disable-next-line no-await-in-loop -- one upload after another, so the capture's order is the listing's.
          const listed = (await p.query(parts)).rows.map(
            (part) => `${valueText(part.PartNumber)} of ${valueText(part.Size)}`,
          );
          names.push(`${key}: ${listed.join(", ")}`);
        }
        // RustFS and Ceph list by key, Garage by upload id, MinIO and Silo in the order they were started.
        return { rows: names.length, names: names.sort() };
      });
    },
    source: (run, wire) => {
      const connection = connectionOf(run, { role: "root" });
      return onConnected(run, wire, "source", { connection }, async (p) => {
        const { parts } = await p.readObjectSource(["studio-versions"], "bucket");
        const part = parts.find(({ id }) => id === "uploads");
        if (part === undefined || "unavailable" in part) throw new Error(part?.unavailable ?? "no uploads part");
        const { uploads } = JSON.parse(part.text) as { uploads: { key: string; age: string | null }[] };
        // An age is written only of a start time the server gave.
        return { names: uploads.map(({ key, age }) => (age === null ? `${key} without a start time` : key)).sort() };
      });
    },
    none: consoleStep("none", "aws s3api list-multipart-uploads --bucket studio-demo"),
    missing: consoleStep(
      "missing",
      `aws s3api list-parts --bucket ${MISSING_UPLOAD.bucket} --key ${MISSING_UPLOAD.key} --upload-id ${MISSING_UPLOAD.uploadId}`,
    ),
  },
  // Only a status and names are observed: a link is a credential, so no step returns one.
  A69: {
    opens: (run, wire) => {
      const command = "aws s3api list-objects-v2 --bucket studio-demo --prefix sp/";
      const connection = connectionOf(run, LINKS);
      return onConnected(run, wire, "opens", { connection, command }, async (p) => {
        const names: string[] = [];
        for (const row of (await p.query(command)).rows) {
          const key = valueText(row.Key);
          if (holdsDotSegment(key)) continue;
          // oxlint-disable-next-line no-await-in-loop -- one link after another, each opened before the next is made.
          const body = await (await openedLink(p, key)).arrayBuffer();
          const digest = createHash("md5").update(new Uint8Array(body)).digest("hex");
          if (valueText(row.ETag).includes(digest)) names.push(`studio-demo/${key}`);
        }
        return { names };
      });
    },
    expired: (run, wire) => {
      const connection = connectionOf(run, LINKS);
      return onConnected(run, wire, "expired", { connection }, async (p) => {
        const answer = await openedLink(p, "data/table.csv", " --expires-in 1", 3_000);
        await answer.body?.cancel();
        return { headers: { status: String(answer.status) } };
      });
    },
    missing: consoleStep("missing", `aws s3 presign s3://${MISSING_OBJECT.bucket}/${MISSING_OBJECT.key}`, LINKS),
    "not-allowed": consoleStep("not-allowed", "aws s3 presign s3://studio-demo/data/table.csv"),
  },
  A76: Object.fromEntries(
    Object.entries(HELD_CONNECTIONS).flatMap(([held, plan]) =>
      S3_WRITE_KINDS.map((kind) => [`${kind}, ${held}`, consoleStep(`${kind}, ${held}`, WRITE_COMMANDS[kind], plan)]),
    ),
  ),
  A77: {
    bucket: writeStep("bucket", "studio-demo", [], async (p) => {
      const names: string[] = [];
      const object = `s3://${WRITTEN}/a.txt`;
      try {
        for (const command of [
          `aws s3 mb s3://${WRITTEN}`,
          `aws s3 mb s3://${WRITTEN}`,
          `aws s3 cp s3://studio-demo/meta/tagged.txt ${object}`,
          `aws s3 rb s3://${WRITTEN}`,
          `aws s3 rm ${object}`,
          `aws s3 rb s3://${WRITTEN}`,
          `aws s3 rb s3://${WRITTEN}`,
        ])
          // oxlint-disable-next-line no-await-in-loop -- each command reads what the one before it left.
          names.push(await written(p, command));
        return names;
      } finally {
        // What a failed run left: the object, then the bucket, each only where it is there.
        const { rows } = await p.query("aws s3api list-buckets");
        if (rows.some((row) => Object.values(row).includes(WRITTEN))) {
          if ((await thereOrGone(p, WRITTEN, "a.txt")) === "there") await p.query(`aws s3 rm ${object}`);
          await p.query(`aws s3 rb s3://${WRITTEN}`);
        }
      }
    }),
    object: writeStep("object", "studio-demo", [`${WRITTEN}/copy.txt`], async (p) => {
      const copy = `aws s3 cp s3://studio-demo/meta/tagged.txt s3://studio-demo/${WRITTEN}/copy.txt`;
      const remove = `aws s3 rm s3://studio-demo/${WRITTEN}/copy.txt`;
      const first = await written(p, copy);
      const second = await written(p, copy);
      const [source, copied] = [await copiedFields(p, "meta/tagged.txt"), await copiedFields(p, `${WRITTEN}/copy.txt`)];
      return [
        first,
        second,
        source === copied ? "as its source" : `${copied}, not ${source}`,
        await written(p, remove),
        await written(p, remove),
      ];
    }),
    tags: writeStep("tags", "studio-demo", [`${WRITTEN}/tagged.txt`], async (p) => {
      const key = `${WRITTEN}/tagged.txt`;
      const put = (tagSet: string) =>
        written(p, `aws s3api put-object-tagging --bucket studio-demo --key ${key} --tagging '{"TagSet":${tagSet}}'`);
      await p.query(`aws s3 cp s3://studio-demo/meta/tagged.txt s3://studio-demo/${key}`);
      const [source, copied] = [await tagsOf(p, "meta/tagged.txt"), await tagsOf(p, key)];
      return [
        source === copied && source !== "" ? "as its source" : `${copied}, not ${source}`,
        await put('[{"Key":"stage","Value":"live"}]'),
        await tagsOf(p, key),
        await put("[]"),
        await tagsOf(p, key),
      ];
    }),
    special: writeStep("special", "studio-demo", [], async (p) => {
      const names: string[] = [];
      const { rows } = await p.query("aws s3api list-objects-v2 --bucket studio-demo --prefix sp/");
      for (const row of rows) {
        const key = valueText(row.Key);
        if (holdsDotSegment(key)) continue;
        const source = shellSpelling(`s3://studio-demo/${key}`);
        const copy = shellSpelling(`s3://studio-demo/${WRITTEN}/${key}`);
        // oxlint-disable-next-line no-await-in-loop -- one copy after another, each deleted before the next is made.
        const [made] = (await p.query(`aws s3 cp ${source} ${copy}`)).rows;
        // oxlint-disable-next-line no-await-in-loop -- as above.
        await p.query(`aws s3 rm ${copy}`);
        const etag = (value: unknown) => valueText(value).replaceAll('"', "");
        if (etag(made?.ETag) === etag(row.ETag)) names.push(`studio-demo/${key}`);
      }
      return names;
    }),
  },
  A78: {
    undo: writeStep("undo", "studio-versions", [`${WRITTEN}/state.txt`], async (p) => {
      const key = `${WRITTEN}/state.txt`;
      const from = (source: string) => written(p, `aws s3 cp s3://studio-demo/${source} s3://studio-versions/${key}`);
      const remove = (id: string | undefined) =>
        written(p, `aws s3api delete-object --bucket studio-versions --key ${key} --version-id='${id}'`);
      const names = [await from("data/table.csv"), await from("meta/tagged.txt")];
      names.push(
        await written(p, `aws s3 rm s3://studio-versions/${key}`),
        await thereOrGone(p, "studio-versions", key),
      );
      const [marker, newest, oldest] = (await versionIdsOf(p, "studio-versions", key)) ?? [];
      names.push(await remove(marker), await thereOrGone(p, "studio-versions", key));
      names.push(await remove(oldest), await remove(newest), await thereOrGone(p, "studio-versions", key));
      return names;
    }),
    "missing version": writeStep("missing version", "studio-versions", [`${WRITTEN}/kept.txt`], async (p) => {
      const key = `${WRITTEN}/kept.txt`;
      const copy = `aws s3 cp s3://studio-demo/meta/tagged.txt s3://studio-versions/${key}`;
      await p.query(copy);
      await p.query(copy);
      const refusal = await written(
        p,
        `aws s3api delete-object --bucket studio-versions --key ${key} --version-id ${MISSING_VERSION.versionId}`,
      );
      const there = await thereOrGone(p, "studio-versions", key);
      const versions = await versionIdsOf(p, "studio-versions", key);
      return [refusal, there, versions === null ? "no versions" : `${versions.length} versions`];
    }),
  },
  A79: {
    abort: writeStep("abort", "studio-demo", [], async (p, run) => {
      const { port, region } = S3_TARGETS[run.target];
      const key = `${WRITTEN}/started.bin`;
      const server = { port, region, root: run.principals.root };
      const uploadId = await startUpload(server, "studio-demo", key, Buffer.from("7 bytes"));
      const abort = `aws s3api abort-multipart-upload --bucket studio-demo --key ${key} --upload-id='${uploadId}'`;
      return [await written(p, abort), await written(p, abort)];
    }),
  },
  A46: { console: consoleStep("console", "aws s3api list-buckets") },
  A47: {
    top: consoleStep("top", "aws s3 ls s3://studio-demo/"),
    recursive: consoleStep("recursive", "aws s3 ls s3://studio-demo/data/ --recursive"),
    continued: consoleStep("continued", "aws s3 ls \\\n  s3://studio-demo/data/ --recursive"),
  },
  A68: {
    demo: consoleStep("demo", "find s3://studio-demo/data/ --name '*.csv'"),
    "last-page": consoleStep("last-page", "find s3://studio-bulk/many/ --name 'k-2499'"),
    summary: (run, wire) => {
      const command = "aws s3 ls s3://studio-bulk/many/ --recursive --summarize";
      const connection = connectionOf(run, { role: "root" });
      return onConnected(run, wire, "summary", { connection, command }, async (p) => {
        const { notices = [] } = await consoleRun(p, command);
        const total = notices.map((notice) => /^Total Objects: (\d+)\. Total Size: \d+\.$/.exec(notice)?.[1]);
        return { rows: Number(total.find((objects) => objects !== undefined)) };
      });
    },
  },
  A48: { console: consoleStep("console", "aws s3api head-object --bucket studio-demo --key data/table.csv") },
  A49: { csv: previewStep("csv", "data/table.csv"), parquet: previewStep("parquet", "parquet/fx-zstd.parquet") },
  A50: commandSteps(A50_COMMANDS),
  A51: commandSteps(A51_COMMANDS),
  A58: {
    console: consoleStep("console", "aws s3api list-objects-v2 --bucket studio-demo --prefix data/ --delimiter /"),
  },
  A59: { console: consoleStep("console", "aws s3api head-bucket --bucket studio-demo") },
  A60: { console: consoleStep("console", "aws s3api get-object-tagging --bucket studio-demo --key meta/tagged.txt") },
  A61: { console: consoleStep("console", "aws s3api get-bucket-location --bucket studio-demo") },
  A62: { console: consoleStep("console", "aws s3api get-bucket-versioning --bucket studio-versions") },
  A64: { console: consoleStep("console", "aws s3 ls s3://studio-demo/ --endpoint-url http://169.254.169.254/") },
  A70: settingRunners("studio-empty", "root"),
  A71: settingRunners("studio-demo", "root"),
  A72: settingRunners("studio-empty", "browse"),
  A73: {
    source: (run, wire) => {
      const connection = connectionOf(run, { role: "root" });
      return onConnected(run, wire, "source", { connection }, async (p) => {
        const { parts } = await p.readObjectSource(["studio-empty"], "bucket");
        return { headers: Object.fromEntries(parts.map((part) => [part.id, partForm(part)])) };
      });
    },
  },
  A66: Object.fromEntries(
    Object.entries(A66_TOKENS).map(([name, token]) => [
      name,
      consoleStep(name, `aws s3api list-objects-v2 --bucket studio-demo --starting-token ${token}`),
    ]),
  ),
  A66b: {
    foreign: async (run, wire) => {
      const connection = connectionOf(run, { role: "root" });
      const cursor = (await withProvider(provider(run, wire, connection), (p) => walk(p, "studio-bulk/folders/", 1)))
        .cursor;
      const token = Buffer.from(JSON.stringify({ ContinuationToken: serverToken(cursor) })).toString("base64");
      const command = `aws s3api list-objects-v2 --bucket studio-demo --starting-token ${token}`;
      return step(run, wire, "foreign", { connection, command }, async () => {
        const before = wire.seen.length;
        await withProvider(provider(run, wire, connection), (p) => consoleRun(p, command));
        // The listings the command sent, not the connect probe that precedes them.
        return {
          rows: wire.seen.slice(before).filter((request) => queryValue(request.query, "list-type") === "2").length,
        };
      });
    },
  },
  A52: {
    wire: wireStep("A52", "wire"),
    "readonly-off": consoleStep("readonly-off", "aws s3api list-buckets", { role: "root", readOnly: false }),
  },
  A53: { run: wireStep("A53") },
  A54: { run: wireStep("A54") },
  A65: {
    run: (run, wire) => {
      if (run.live === undefined) return needsLive("A65");
      const live = run.live;
      return step(run, wire, "run", { connection: connectionOf(run, { role: "root" }) }, async () => ({
        rows: live.secretHits(),
      }));
    },
  },
  A57: {
    cancel: (run, wire) => {
      const command = "aws s3 ls s3://studio-bulk/many/ --recursive";
      const connection = connectionOf(run, { role: "root" });
      return step(run, wire, "cancel", { connection, command }, () =>
        withProvider(provider(run, wire, connection), async (p) => {
          const before = wire.seen.length;
          const running = p.query(command, "row-a57");
          const started = Date.now();
          while (wire.seen.length === before && Date.now() - started < 5_000)
            // oxlint-disable-next-line no-await-in-loop -- polls until the request is on the wire, so the cancel comes while it is in flight.
            await new Promise((resolve) => setTimeout(resolve, 2));
          const atCancel = wire.seen.length;
          await p.cancelQuery("row-a57");
          const outcome = await running.then(
            () => "finished",
            (error: unknown) => (error instanceof QueryCancelledError ? "cancelled" : (error as Error).message),
          );
          if (outcome !== "cancelled") throw new Error(`the listing ${outcome} instead of ending cancelled`);
          await new Promise((resolve) => setTimeout(resolve, 200));
          return { rows: wire.seen.length - atCancel };
        }),
      );
    },
    again: walkStep("again", "studio-bulk/many/", { role: "root" }, 1),
  },
};

/** Runs the given steps of one row in order, with one request recorder for the row. */
export async function runS3Row(id: string, run: S3RunContext, steps: readonly string[]): Promise<readonly S3StepRun[]> {
  const runners = S3_RUNNERS[id];
  if (runners === undefined) throw new Error(`no runner for ${id}`);
  const wire = observe(run.createTransport);
  const runs: S3StepRun[] = [];
  for (const name of steps) {
    const runner = runners[name];
    if (runner === undefined) throw new Error(`${id} has no step ${name}`);
    // oxlint-disable-next-line no-await-in-loop -- the steps run in order on one server, each reading what the one before it left.
    runs.push(await runner(run, wire));
  }
  return runs;
}

/** The steps of a row that a target runs: every step of its cell that is neither not applicable nor a host check. */
export function applicableSteps(row: S3AcceptanceRow, target: S3Target): string[] {
  return row.expect[target]
    .filter(({ outcome }) => outcome.kind !== "not-applicable" && outcome.kind !== "host-check")
    .map(({ step: name }) => name);
}

/** One step a target's cell names as Studio's host check, with the host title that holds it. */
export interface S3HostCheckStep {
  readonly row: S3AcceptanceRow["id"];
  readonly step: string;
  readonly target: S3Target;
  readonly holder: string;
}

/** Every step of every target's cell that is Studio's host check: no runner runs it, and no replay answers it. */
export const HOST_CHECK_STEPS: readonly S3HostCheckStep[] = S3_ACCEPTANCE.flatMap((row) =>
  S3_TARGET_NAMES.flatMap((target) =>
    row.expect[target].flatMap(({ step: name, outcome }) =>
      outcome.kind === "host-check" ? [{ row: row.id, step: name, target, holder: outcome.holder }] : [],
    ),
  ),
);

/** The surface the `surface` scenario walks: root, no pin, five buckets, the Keys panel's sample object. */
export const S3_CONFORMANCE = {
  buckets: 5,
  sampleBucket: "studio-demo",
  // The Source tab answers a missing bucket or object with an unavailable part and never raises, so the authored
  // absence is a bucket name the bucket rule refuses before any request: it names nothing on any server.
  absentBucket: "-no-such-bucket-",
  keyBrowserSample: joinVirtualKey("studio-demo", "data/table.csv"),
} as const;

/** `answer`, held to the SDK's own check of a tree answer to `request`; a refusal fails by name. */
function checkedTree(request: Parameters<typeof checkTreeAnswer>[0], answer: unknown): void {
  const check = checkTreeAnswer(request, answer);
  if (check.kind !== "read")
    throw new Error(`the SDK refused the ${request.action} answer: ${JSON.stringify(check.refusals)}`);
}

/** `document`, held to the SDK's own check of a Source answer for `path`; a refusal fails by name. */
function checkedSource(path: readonly string[], kind: string, document: unknown): void {
  const check = checkSourceAnswer({ path, kind }, document);
  if (check.kind !== "read") throw new Error(`the SDK refused the Source answer: ${JSON.stringify(check.refusals)}`);
}

/**
 * The object surface as the record serves it, every answer held to the SDK's own checks (`checkTreeAnswer`,
 * `checkSourceAnswer`), in the order Studio's object-surface contract made these calls when the captures were recorded,
 * so the recorded exchanges answer them: the root holds no container; the bucket kind alone is counted, at five; it
 * lists five buckets, each once, at the root, none with a status, the sample among them; the sample describes no columns, and the bucket
 * kind's bulk read, unbounded and with limit 1, describes none either, with nothing cut; the first listed bucket's
 * Source tab reads and names its creation date, the absent bucket's is refused, and the Keys panel's sample object's Source tab reads twice to the
 * same document (the contract's second read was bounded; the record's Source call takes no bound, so it reads whole).
 */
export async function assertS3Surface(p: ServedProvider): Promise<void> {
  const containers = await p.listContainers();
  checkedTree({ action: "containers" }, { containers });
  if (containers.length !== 0) throw new Error(`the root holds ${containers.length} container(s), expected none`);
  const counts = await p.countObjects([]);
  checkedTree({ action: "count", container: [] }, { counts });
  const bucketCount = counts.bucket;
  if (Object.keys(counts).join(",") !== "bucket" || bucketCount === undefined || !("count" in bucketCount))
    throw new Error(`countObjects answered ${JSON.stringify(counts)}, expected the bucket kind alone`);
  if (bucketCount.count !== S3_CONFORMANCE.buckets)
    throw new Error(`countObjects counted ${bucketCount.count} buckets, expected ${S3_CONFORMANCE.buckets}`);
  const buckets = await p.listObjects([], "bucket");
  checkedTree({ action: "list", container: [], kind: "bucket" }, { objects: buckets });
  const names = buckets.map((object) => object.path.join("/"));
  if (buckets.length === 0 || new Set(names).size !== names.length)
    throw new Error(`listObjects answered ${JSON.stringify(names)}, expected each bucket once`);
  if (buckets.some((object) => object.kind !== "bucket" || object.path.length !== 1))
    throw new Error("listObjects answered an object that is not a bucket at the root");
  if (buckets.some((object) => object.status !== undefined))
    throw new Error("listObjects gave a bucket a status, which Studio draws as a warning");
  if (!names.includes(S3_CONFORMANCE.sampleBucket))
    throw new Error(`listObjects did not answer the sample bucket ${S3_CONFORMANCE.sampleBucket}`);
  const detail = await p.describeObject([S3_CONFORMANCE.sampleBucket], "bucket");
  checkedTree({ action: "describe", path: [S3_CONFORMANCE.sampleBucket], kind: "bucket" }, { detail });
  if (detail.columns.length !== 0) throw new Error("the sample bucket describes columns, and the bucket kind has none");
  for (const limit of [undefined, 1] as const) {
    // oxlint-disable-next-line no-await-in-loop -- the unbounded read, then the bounded one, as the contract read them.
    const batch = await p.describeObjects([], "bucket", limit);
    checkedTree(
      { action: "describeMany", container: [], kind: "bucket", ...(limit === undefined ? {} : { limit }) },
      batch,
    );
    if (batch.details.length !== 0 || batch.truncated !== undefined)
      throw new Error(
        `the bucket kind's bulk read answered ${JSON.stringify(batch)}, expected no column set and no cut`,
      );
  }
  const first = buckets[0];
  const firstDocument = await p.readObjectSource(first.path, "bucket");
  checkedSource(first.path, "bucket", firstDocument);
  const [overview] = firstDocument.parts;
  if (!("text" in overview) || typeof (JSON.parse(overview.text) as { created?: unknown }).created !== "string")
    throw new Error(`the Source tab of ${first.path.join("/")} names no creation date`);
  const absent = await p.readObjectSource([S3_CONFORMANCE.absentBucket], "bucket").then(
    () => undefined,
    (error: unknown) => error,
  );
  if (absent === undefined) throw new Error(`the Source tab of ${S3_CONFORMANCE.absentBucket} answered a document`);
  const sample = [S3_CONFORMANCE.keyBrowserSample];
  const read = await p.readObjectSource(sample, "object");
  checkedSource(sample, "object", read);
  const again = await p.readObjectSource(sample, "object");
  if (JSON.stringify(again) !== JSON.stringify(read))
    throw new Error("the Keys panel sample's Source tab answered a different document on its second read");
}

/** The `surface` scenario. */
export async function runS3Surface(run: S3RunContext): Promise<readonly S3StepRun[]> {
  const wire = observe(run.createTransport);
  const connection = connectionOf(run, { role: "root" });
  return [
    await step(run, wire, "surface", { connection }, () =>
      withProvider(provider(run, wire, connection), async (p) => (await assertS3Surface(p), {})),
    ),
  ];
}

// ============================================================================
// The bucket fingerprint: proof that a run changed nothing
// ============================================================================

export const S3_FIXTURE_BUCKETS = [
  "studio-demo",
  "studio-scoped",
  "studio-versions",
  "studio-bulk",
  "studio-empty",
] as const;

function call() {
  return { signal: AbortSignal.timeout(60_000), deadline: Date.now() + 60_000 };
}

/**
 * The sha256 per fixture bucket of every key, size and ETag a ListObjectsV2 walk answers, and for studio-versions of
 * every version entry as well. A server that answers ListObjectVersions with 501 (Garage) has no versions to hash, so
 * that bucket's digest is its listing alone; any other error fails the fingerprint.
 */
export async function s3Fingerprint(
  target: S3Target,
  principals: S3Principals,
  createTransport: S3TransportFactory,
  socketEgress: Parameters<typeof s3TransportOptions>[1],
  clock: () => Date = () => new Date(),
  ca?: string,
): Promise<Readonly<Record<string, string>>> {
  const options = buildS3ConnectionOptions(connectionInput(s3LiveConnection(target, principals, { role: "root" }, ca)));
  if (options.credentials === null) throw new Error("the fingerprint signs as root, and root has no key pair");
  const transport = createTransport({ ...s3TransportOptions(options, socketEgress, clock), maxSockets: 1 });
  const client = createS3Client(transport);
  try {
    const fingerprint: Record<string, string> = {};
    for (const bucket of S3_FIXTURE_BUCKETS) {
      const hash = createHash("sha256");
      let token: string | undefined;
      do {
        // oxlint-disable-next-line no-await-in-loop -- each page starts after the continuation token of the page before it.
        const page = await client.listObjectsV2(
          { bucket, prefix: "", maxKeys: 1000, ...(token === undefined ? {} : { continuationToken: token }) },
          call(),
        );
        for (const entry of page.keys) hash.update(`${entry.key}\u0000${entry.size}\u0000${entry.etag ?? ""}\n`);
        token = page.isTruncated ? page.nextToken : undefined;
      } while (token !== undefined);
      if (bucket === "studio-versions") {
        try {
          // oxlint-disable-next-line no-await-in-loop -- the versions are read after the listing of the same bucket, one request at a time.
          const versions = await client.listObjectVersions({ bucket, prefix: "", maxKeys: 1000 }, call());
          if (versions.isTruncated)
            throw new Error(
              `the ListObjectVersions listing of ${bucket} is truncated, so the fingerprint would miss entries`,
            );
          for (const entry of versions.entries)
            hash.update(
              `v\u0000${entry.key}\u0000${entry.versionId ?? ""}\u0000${entry.deleteMarker}\u0000${entry.size ?? ""}\u0000${entry.etag ?? ""}\n`,
            );
        } catch (error) {
          if (!(error instanceof S3ServerError && error.status === 501)) throw error;
        }
      }
      fingerprint[bucket] = hash.digest("hex");
    }
    return fingerprint;
  } finally {
    transport.close();
  }
}

// ============================================================================
// The recorder the harness and the live check share
// ============================================================================

/**
 * A recording run: the factory and the signer wrapper a provider is built with, and the exchanges they saw. The signer
 * runs inside the transport at send time, so the signer wrapper records each input and the headers it returned, and
 * the transport wrapper pairs that record with the request's target and its answer, in the order the requests were
 * made, whatever the order of their answers. A signed request must leave exactly one new signer record of its own
 * method and target that no other request has taken, so a concurrent read can never pair a request with another's
 * signature. An unsigned request is recorded from the same input the transport builds, so the replay rebuilds the same
 * headers.
 */
export function s3Recorder(factory: S3TransportFactory, scenario: string) {
  const exchanges: S3Exchange[] = [];
  /** The place of each recorded exchange among the requests made, in the order of `exchanges`. */
  const places: number[] = [];
  const signed: {
    readonly input: SigningInput;
    readonly headers: Readonly<Record<string, string>>;
    taken: boolean;
  }[] = [];
  let made = 0;
  let step = scenario;
  const createTransport: S3TransportFactory = (transportOptions) => {
    const inner = factory(transportOptions);
    return {
      async request(request) {
        const signs = transportOptions.signer !== undefined;
        const before = signed.length;
        const place = made++;
        const response = await inner.request(request);
        const { path: target, query } = request.target;
        const own = signed
          .slice(before)
          .filter(
            ({ input, taken }) =>
              !taken && input.method === request.method && input.path === target && input.query === query,
          );
        if (signs && own.length !== 1)
          throw new Error(
            `${scenario} step ${step}: a signed request left ${own.length} signer records, not exactly one`,
          );
        const record = signs ? own[0] : undefined;
        if (record !== undefined) record.taken = true;
        const sent =
          record === undefined
            ? requestOf(signingInput(transportOptions, request, undefined), {})
            : requestOf(record.input, record.headers);
        const at = places.filter((other) => other < place).length;
        places.splice(at, 0, place);
        exchanges.splice(at, 0, { step, request: sent, answer: answerOf(response) });
        return response;
      },
      close: () => inner.close(),
    };
  };
  return {
    exchanges,
    createTransport,
    signerWrapper: (signer: RequestSigner) =>
      recordingSigner(signer, (input, headers) => void signed.push({ input, headers, taken: false })),
    setStep(name: string) {
      step = name;
    },
  };
}
