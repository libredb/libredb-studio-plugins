/**
 * Which files each gRPC seam guard holds, in one place.
 *
 * The transport guard's repository-wide default (scripts/tests/guards/grpc-seam.test.ts, G14) is that no file no row
 * here holds, read through `heldByARow`, imports @grpc/grpc-js, @grpc/proto-loader, a provider's descriptor or its
 * generator. Each provider's own seam guard (providers/<name>/tests/unit/seam-guard.test.ts) reads the files of its
 * row, so the files a guard holds and the files G14 reads are two halves of one list. A new gRPC provider adds its row
 * here and edits no other provider's guard.
 *
 * The transport row holds the SDK's gRPC entry, sdk/src/grpc/, its tests and helpers, and this guard.
 * Ported from libredb-studio's tests/helpers/grpc-seam-holdings.ts.
 */

/** One gRPC seam guard's share of the repository. */
export interface GrpcSeamHolding {
  /** Files this row's own guard holds, which the transport guard's repository-wide default (G14) skips. */
  readonly held: readonly RegExp[];
  /** The provider directory the TLS check reads (G10); absent for the transport row. */
  readonly providerDirectory?: string;
}

export const GRPC_SEAM_HOLDINGS: Readonly<Record<string, GrpcSeamHolding>> = {
  transport: {
    held: [
      /^sdk\/src\/grpc\//,
      /^sdk\/tests\/grpc\//,
      /^sdk\/tests\/helpers\/grpc-/,
      /^scripts\/tests\/guards\/grpc-seam\.test\.ts$/,
      /^scripts\/tests\/helpers\/grpc-seam-holdings\.ts$/,
    ],
  },
  chirpstack: { held: [/^providers\/chirpstack\//], providerDirectory: "providers/chirpstack/src" },
  etcd: { held: [/^providers\/etcd\//], providerDirectory: "providers/etcd/src" },
  gnmi: { held: [/^providers\/gnmi\//], providerDirectory: "providers/gnmi/src" },
  milvus: { held: [/^providers\/milvus\//], providerDirectory: "providers/milvus/src" },
  oxia: { held: [/^providers\/oxia\//], providerDirectory: "providers/oxia/src" },
  spanner: { held: [/^providers\/spanner\//], providerDirectory: "providers/spanner/src" },
  spark: { held: [/^providers\/spark\//], providerDirectory: "providers/spark/src" },
  surrealdb: { held: [/^providers\/surrealdb\//], providerDirectory: "providers/surrealdb/src" },
};

/** Whether a repository path is held by a row's own guard: any row's `held` pattern matches it. */
export function heldByARow(path: string): boolean {
  return Object.values(GRPC_SEAM_HOLDINGS).some((holding) => holding.held.some((pattern) => pattern.test(path)));
}
