/**
 * A key's value handed over as a file (`objects.content`, #152): `stat` states the value's size, its name and the
 * `mod_revision` its bytes are, and `read` answers one range of exactly that revision.
 *
 * etcd has no ranged read of a value, so every range reads the whole value, at most `ETCD_RECEIVE_CAP_BYTES`, and cuts
 * the bytes from it. The value is read at the etcd revision equal to that `mod_revision`, so a key written or deleted
 * after the stat still gives the stated bytes while etcd keeps them. etcd refuses a revision below its compact revision
 * even where the key has not changed since, as most keys of a compacted cluster have not, so a refused revision has the
 * key read once more as it stands: the same `mod_revision` is the same bytes, and any other answers `changed`.
 *
 * A withheld value is `values.ts`'s decision, as on every surface; a key withheld by its name alone never reaches
 * here, since the record refuses it before any request.
 */
import {
  CONTENT_TEXT_MAX,
  type ContentReadAnswer,
  type ContentReadRequest,
  type ContentStatAnswer,
} from "@libredb/provider-sdk/calls";
import { type EtcdBytes, type EtcdClient, EtcdError, type EtcdInt64, type EtcdKeyValue } from "./client";
import { toProviderError } from "./errors";
import { INT64_MAX, typedKey } from "./keys";
import { QueryError } from "./kinds";
import { type EtcdSurfaceContext, surfaceErrorContext } from "./objects";
import { cutText, withheldLabel } from "./values";

type ContentClient = Pick<EtcdClient, "range">;

/** A revision as a stat answers one: a positive int64. etcd reads 0 and below as the newest revision. */
const STATED_REVISION = /^[1-9][0-9]{0,18}$/;

/** Whether `text` is a revision a stat, or an upload's look (upload.ts), can have answered. */
export function isStatedRevision(text: string): boolean {
  return STATED_REVISION.test(text) && BigInt(text) <= INT64_MAX;
}

/**
 * The file name a key's value takes: the key's last segment that is not empty, or the whole key where there is none,
 * cut to the contract's bound before its extension, so the extension stays, where it has one that fits.
 */
export function contentFileName(key: string): string {
  const name = key.split("/").findLast((segment) => segment !== "") ?? key;
  const max = CONTENT_TEXT_MAX.fileName;
  if (name.length <= max) return name;
  const dot = name.lastIndexOf(".");
  // The name is past the bound, so no dot, and one that begins the name, leave an extension that does not fit.
  const extension = name.length - dot < max ? name.slice(dot) : "";
  return cutText(name, max - extension.length) + extension;
}

/** The key as it stood at `revision`, or as it stands now, its failure still etcd's own. */
async function keyAt(
  client: ContentClient,
  context: EtcdSurfaceContext,
  key: EtcdBytes,
  revision?: EtcdInt64,
): Promise<EtcdKeyValue | undefined> {
  const answer = await client.range(
    { key, limit: 1, ...(revision === undefined ? {} : { revision }) },
    { signal: context.signal, deadline: context.deadline },
  );
  return answer.kvs[0];
}

/** A failed read in the words the Source tab gives it (objects.ts `keySource`). */
function worded(error: unknown, context: EtcdSurfaceContext, key: EtcdBytes): Error {
  return toProviderError(error, surfaceErrorContext(context, "get", { range: typedKey(key, "command-line") }));
}

/**
 * What a reader is about to take of `key`, whose path is `text`. A withheld value, and a key etcd says this user may
 * not read, answer `unavailable` in the Source tab's sentence; a key etcd does not hold is raised as the Source is.
 */
export async function statEtcdContent(
  client: ContentClient,
  context: EtcdSurfaceContext,
  key: EtcdBytes,
  text: string,
): Promise<ContentStatAnswer> {
  let kv: EtcdKeyValue | undefined;
  try {
    kv = await keyAt(client, context, key);
  } catch (error) {
    const failure = worded(error, context, key);
    if (error instanceof EtcdError && error.category === "permission-denied") return { unavailable: failure.message };
    throw failure;
  }
  if (kv === undefined) throw new QueryError(`etcd holds no key ${typedKey(key, "command-line")}`);
  const withheld = withheldLabel(kv.key, kv.value);
  if (withheld !== undefined) return { unavailable: withheld };
  return { size: kv.value.length, revision: kv.modRevision, fileName: contentFileName(text), mediaType: null };
}

/** The key at the stated revision, or, where etcd has compacted that revision, as it stands now. */
async function statedKey(
  client: ContentClient,
  context: EtcdSurfaceContext,
  key: EtcdBytes,
  revision: EtcdInt64,
): Promise<EtcdKeyValue | undefined> {
  try {
    return await keyAt(client, context, key, revision);
  } catch (error) {
    if (error instanceof EtcdError && error.category === "compacted") return keyAt(client, context, key);
    throw error;
  }
}

/** One range of the value `request.revision` names, or that etcd no longer keeps that revision of the key. */
export async function readEtcdContent(
  client: ContentClient,
  context: EtcdSurfaceContext,
  key: EtcdBytes,
  request: ContentReadRequest,
): Promise<ContentReadAnswer> {
  const { revision, offset, length } = request;
  if (!isStatedRevision(revision)) {
    throw new QueryError("The revision is not one a key's stat answered, so nothing was read.");
  }
  const kv = await statedKey(client, context, key, revision).catch((error: unknown) => {
    throw worded(error, context, key);
  });
  if (kv === undefined || kv.modRevision !== revision) return { changed: true };
  const withheld = withheldLabel(kv.key, kv.value);
  if (withheld !== undefined) throw new QueryError(withheld);
  return { bytes: kv.value.subarray(offset, offset + length) };
}
