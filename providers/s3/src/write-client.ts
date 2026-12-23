/**
 * The client of the writes: one function per write, each one PUT or DELETE in one limiter permit, over the session's
 * byte transport. Only a session whose connection may write holds one (`write-policy.ts`), and only its transport sends
 * the two methods.
 *
 * No write is retried, and none is conditional: of the servers measured only RustFS compares an If-None-Match on a copy,
 * so the console looks first (`console/writes.ts`) and says what it saw. A copy answers 200 before it is done, and one
 * that fails then holds an error document; a success of any write that holds one is read as the failure it is, and one
 * that holds a web page as no answer of an S3 server. A tag set goes with its SHA-256 in
 * `x-amz-checksum-sha256`, which S3 checks before it stores the set.
 */
import type { ByteTransport } from "@libredb/provider-sdk/net";
import {
  answerProblem,
  errorOf,
  isSuccess,
  type S3CallOptions,
  type S3Operation,
  type Sent,
  send,
  withPermit,
  xmlRoot,
} from "./client";
import { S3_LIST_RESPONSE_BYTES, S3_SMALL_RESPONSE_BYTES } from "./constants";
import { objectPath, s3Query } from "./encoding";
import type { S3ObjectName } from "./errors";
import { firstHeader } from "./headers";
import type { ProviderLimiter } from "./limiter";
import { type CopyResult, type ObjectTag, readCopyResult } from "./shapes";
import { sha256Checksum } from "./sigv4";
import { readXml } from "./xml";

/** What a server says of a delete: the marker it added or removed, and the version it added or deleted. */
export interface DeleteResult {
  readonly deleteMarker: boolean;
  /** "null" is the version S3 names so; null: the server named none. */
  readonly versionId: string | null;
}

export interface CopyRequest {
  readonly source: S3ObjectName;
  readonly bucket: string;
  readonly key: string;
}

export interface UploadName {
  readonly bucket: string;
  readonly key: string;
  readonly uploadId: string;
}

export interface S3WriteClient {
  /** The object as it is now, or the version `versionId` names. */
  deleteObject(target: S3ObjectName, call: S3CallOptions): Promise<DeleteResult>;
  copyObject(request: CopyRequest, call: S3CallOptions): Promise<CopyResult & { readonly versionId: string | null }>;
  /** Replaces the whole tag set. */
  putObjectTagging(target: S3ObjectName, tags: readonly ObjectTag[], call: S3CallOptions): Promise<void>;
  abortMultipartUpload(upload: UploadName, call: S3CallOptions): Promise<void>;
  createBucket(bucket: string, call: S3CallOptions): Promise<void>;
  deleteBucket(bucket: string, call: S3CallOptions): Promise<void>;
}

/** The region a bucket is made in when the request names none; S3 refuses it named. */
const UNNAMED_REGION = "us-east-1";

/** Text as an XML document carries it: a line end or a tab is written as a reference, since a reader folds a bare one. */
const xmlText = (text: string): string => text.replace(/[&<>\t\n\r]/g, (character) => `&#${character.charCodeAt(0)};`);

const xmlBody = (document: string) => ({
  bytes: new TextEncoder().encode(document),
  contentType: "application/xml",
});

const versionQuery = ({ versionId }: S3ObjectName): readonly (readonly [string, string])[] =>
  versionId === undefined ? [] : [["versionId", versionId]];

/** The object a copy reads, as `x-amz-copy-source` names it. */
function copySource(source: S3ObjectName): string {
  const query = s3Query(versionQuery(source));
  return `${objectPath(source.bucket, source.key)}${query === "" ? "" : `?${query}`}`;
}

/** `region` is the one the connection signs for, which a new bucket is made in. */
export function createS3WriteClient(transport: ByteTransport, limiter: ProviderLimiter, region: string): S3WriteClient {
  /** A write whose success needs no document: one that holds an error or a web page is no success. */
  async function done(sent: Sent, call: S3CallOptions) {
    const response = await send(transport, sent, call);
    if (!isSuccess(response.status)) throw errorOf(sent, response, true);
    const read = response.bytes.length === 0 ? undefined : readXml(response.bytes);
    if (read === undefined) return response;
    if (!read.ok) throw answerProblem(sent, response, { kind: "not-s3", xml: read.reason });
    if (read.root.name === "Error") throw errorOf(sent, response, true);
    if (read.root.name.toLowerCase() === "html") throw answerProblem(sent, response, { kind: "not-s3" });
    return response;
  }

  const permitted = <T>(sent: Sent, call: S3CallOptions, run: () => Promise<T>): Promise<T> =>
    withPermit(
      limiter,
      {
        bucket: sent.bucket as string,
        ...(sent.key === undefined ? {} : { key: sent.key }),
        capBytes: sent.capBytes,
      },
      call,
      run,
    );

  const written = async (sent: Sent, call: S3CallOptions): Promise<void> => {
    await permitted(sent, call, () => done(sent, call));
  };

  /** What every write but a copy is: a small answer about the object or bucket `names` names. */
  const small = (
    operation: S3Operation,
    method: "PUT" | "DELETE",
    query: readonly (readonly [string, string])[],
    names: Pick<Sent, "key" | "versionId" | "uploadId"> & { readonly bucket: string },
  ): Sent => ({
    operation,
    method,
    path: objectPath(names.bucket, names.key),
    query: s3Query(query),
    capBytes: S3_SMALL_RESPONSE_BYTES,
    ...names,
  });

  return Object.freeze({
    deleteObject(target: S3ObjectName, call: S3CallOptions) {
      const sent = small("DeleteObject", "DELETE", versionQuery(target), target);
      return permitted(sent, call, async () => {
        const { headers } = await done(sent, call);
        return {
          deleteMarker: firstHeader(headers, "x-amz-delete-marker") === "true",
          versionId: firstHeader(headers, "x-amz-version-id") ?? null,
        };
      });
    },

    copyObject({ source, bucket, key }: CopyRequest, call: S3CallOptions) {
      const sent: Sent = {
        operation: "CopyObject",
        method: "PUT",
        path: objectPath(bucket, key),
        query: "",
        headers: { "x-amz-copy-source": copySource(source) },
        // Ceph writes an element into the answer for as long as the copy runs.
        capBytes: S3_LIST_RESPONSE_BYTES,
        bucket,
        key,
        source,
      };
      return permitted(sent, call, async () => {
        const { root, response } = await xmlRoot(transport, sent, call);
        const result = readCopyResult(root);
        if (result === undefined)
          throw root.name === "Error"
            ? errorOf(sent, response, true)
            : answerProblem(sent, response, { kind: "not-s3" });
        return { ...result, versionId: firstHeader(response.headers, "x-amz-version-id") ?? null };
      });
    },

    putObjectTagging(target: S3ObjectName, tags: readonly ObjectTag[], call: S3CallOptions) {
      const set = tags.map(({ key, value }) => `<Tag><Key>${xmlText(key)}</Key><Value>${xmlText(value)}</Value></Tag>`);
      const body = xmlBody(
        `<Tagging xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><TagSet>${set.join("")}</TagSet></Tagging>`,
      );
      const sent: Sent = {
        ...small("PutObjectTagging", "PUT", [["tagging", ""], ...versionQuery(target)], target),
        headers: { "x-amz-checksum-sha256": sha256Checksum(body.bytes) },
        body,
      };
      return written(sent, call);
    },

    abortMultipartUpload(upload: UploadName, call: S3CallOptions) {
      return written(small("AbortMultipartUpload", "DELETE", [["uploadId", upload.uploadId]], upload), call);
    },

    createBucket(bucket: string, call: S3CallOptions) {
      const sent = small("CreateBucket", "PUT", [], { bucket });
      if (region === UNNAMED_REGION) return written(sent, call);
      const body = xmlBody(
        `<CreateBucketConfiguration xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><LocationConstraint>${xmlText(region)}</LocationConstraint></CreateBucketConfiguration>`,
      );
      return written({ ...sent, body }, call);
    },

    deleteBucket(bucket: string, call: S3CallOptions) {
      return written(small("DeleteBucket", "DELETE", [], { bucket }), call);
    },
  } satisfies S3WriteClient);
}
