/**
 * A file put under a key (`objects.upload`, #197): a look says what the key holds, and one transaction writes the file
 * where the key is still what the look saw.
 *
 * NOTHING IS OVERWRITTEN UNSEEN. The transaction compares the key's `mod_revision`, 0 for a key that is absent, and
 * etcd runs the compare and the put as one, so a key written, deleted or made meanwhile is `changed` and stays as it is.
 * The key is read once more right before it, since E8's content rule asks for the value that is there and the package
 * keeps nothing between two calls; the compare holds that value until the put, its lease with it.
 *
 * THREE ENDS OF THE WRITE: `changed`; an error, where nothing was stored, which is errors.ts's closed list
 * (`writeNotApplied`) and a full database that left the key as it was; and `unconfirmed` for every other answer, since
 * the host tells the reader of an error that nothing was stored.
 *
 * A file is one value, so it is never sent in parts: the manifest's `maxBytes` is etcd's default `--max-request-bytes`,
 * under one part. That bound counts the key and the request's own bytes too, so etcd may refuse a file a little below
 * it, in its own words. etcd keeps no media type, so a file's own is dropped, unread.
 */
import {
  UPLOAD_TEXT_MAX,
  type UploadAnswerOf,
  type UploadExpected,
  type UploadUnconfirmed,
  type UploadWholeRequest,
} from "@libredb/provider-sdk/calls";
import {
  type EtcdBytes,
  type EtcdClient,
  EtcdError,
  type EtcdInt64,
  type EtcdKeyValue,
  type EtcdRangeResponse,
  type EtcdTxnResponse,
} from "./client";
import { isStatedRevision } from "./content";
import { toProviderError, writeNotApplied } from "./errors";
import { assessCommand } from "./guard";
import { leaseHexId, typedKey } from "./keys";
import { QueryError, RefusedBeforeSendError } from "./kinds";
import { type EtcdSurfaceContext, keyOfSourcePath, surfaceErrorContext } from "./objects";
import { rangeCovered } from "./permissions";
import { cutText } from "./values";
import { refuseBeforeSend, refuseStoredValues } from "./write-policy";

type UploadClient = Pick<EtcdClient, "range" | "txn">;

/** The `mod_revision` etcd compares an absent key as. */
const NO_REVISION = "0";

/** A sentence within the contract's bound: a key it names may be longer than that. */
export const sentence = (text: string): string => cutText(text, UPLOAD_TEXT_MAX.sentence);

/** Where a value stays readable once a file takes its place: at `revision`, one it was still the key's value at. */
const oldValueAt = (which: string, revision: EtcdInt64): string =>
  `The value ${which} can be read with get --rev=${revision} until etcd's history is compacted past that revision.`;

/** What becomes of the lease the key holds, in a list that is empty where it holds none. */
const keptLease = ({ lease }: EtcdKeyValue): readonly string[] =>
  lease === "0" ? [] : [`The key keeps its lease ${leaseHexId(lease)}, so etcd deletes the key when that lease ends.`];

/**
 * The key a file is put under, asked before any request: read-only mode (E6) and a protected key (E8) are refused by
 * write-policy.ts, by the rule it applies to a typed put, and a path that names no key as the Source refuses it.
 *
 * @throws {QueryError} Where no file is put under it, in the sentence a look answers.
 */
export function uploadKey(context: Pick<EtcdSurfaceContext, "readOnly">, path: readonly string[]): EtcdBytes {
  const put = { kind: "put", value: new Uint8Array(0), prevKv: false, ignoreValue: false, ignoreLease: false } as const;
  const key = keyOfSourcePath(path);
  const refusal = refuseBeforeSend(assessCommand({ ...put, key }), context);
  if (refusal !== undefined) throw new RefusedBeforeSendError(refusal.message);
  return key;
}

/** The key as it stands now, and the store's revision it was read at. */
async function read(
  client: UploadClient,
  context: EtcdSurfaceContext,
  key: EtcdBytes,
): Promise<{ readonly stored: EtcdKeyValue | undefined; readonly revision: EtcdInt64 }> {
  let answer: EtcdRangeResponse;
  try {
    answer = await client.range({ key, limit: 1 }, { signal: context.signal, deadline: context.deadline });
  } catch (error) {
    throw toProviderError(error, surfaceErrorContext(context, "get", { range: typedKey(key, "command-line") }));
  }
  return { stored: answer.kvs[0], revision: answer.header.revision };
}

/** Why the value that is there is never replaced (E8's content rule), or undefined where it may be. */
function storedRefusal(key: EtcdBytes, stored: EtcdKeyValue | undefined): string | undefined {
  const refusal = refuseStoredValues([{ key, stored: stored?.value }]);
  return refusal === undefined ? undefined : sentence(refusal.message);
}

/** What a file put under `key` would replace, `context` carrying the grants as they are now. */
export async function lookUnderKey(
  client: UploadClient,
  context: EtcdSurfaceContext,
  key: EtcdBytes,
): Promise<UploadAnswerOf<"look">> {
  const { stored, revision } = await read(client, context, key);
  // A right the user does not hold is raised, as etcd's own refusal of the write would be, before a file is sent.
  if (context.principal !== undefined && !rangeCovered({ key }, context.writable)) {
    throw new QueryError(`etcd user ${context.principal.name} may read this key but not write it`);
  }
  const refused = storedRefusal(key, stored);
  if (refused !== undefined) return { refused };
  if (stored === undefined) return { there: null };
  return {
    there: {
      size: stored.value.length,
      revision: stored.modRevision,
      replaced: [oldValueAt("that is there", revision), ...keptLease(stored)].join(" "),
    },
  };
}

/** The `mod_revision` the write compares, `expected` read as untrusted: the browser sends back what a look answered. */
function comparedRevision(expected: UploadExpected): EtcdInt64 {
  if (expected.state === "absent") return NO_REVISION;
  if (!isStatedRevision(expected.revision)) {
    throw new RefusedBeforeSendError("The revision is not one a look at the key answered, so nothing was sent.");
  }
  return expected.revision;
}

/**
 * What a transaction that ended with `error` came to, or a raise where nothing was stored. A full database is asked
 * for by one more read of the key: etcd applies a write before it answers that at apply time, so only a key that is as
 * it was proves that nothing was stored. No other answer is decided by a read, since the write can still commit after
 * it (spec 4.5).
 */
async function unanswered(
  client: UploadClient,
  context: EtcdSurfaceContext,
  key: EtcdBytes,
  compared: EtcdInt64,
  error: EtcdError,
): Promise<UploadUnconfirmed> {
  const words = (write: boolean): string =>
    toProviderError(error, surfaceErrorContext(context, "upload", { write })).message;
  if (error.category !== "no-space") return { unconfirmed: sentence(words(true)) };
  let now: EtcdKeyValue | undefined;
  try {
    now = (await read(client, context, key)).stored;
  } catch (failure) {
    const why = failure instanceof Error ? failure.message : String(failure);
    return {
      unconfirmed: sentence(
        `${words(true)} The read of the key that would have told whether the file was stored failed too: ${why}`,
      ),
    };
  }
  if ((now?.modRevision ?? NO_REVISION) !== compared) return { unconfirmed: sentence(words(true)) };
  throw new QueryError(`${words(false)} The key is as it was before the upload, so nothing was stored.`);
}

/** Writes the file as the key's value, where the key is still what `expected` says. */
export async function putUnderKey(
  client: UploadClient,
  context: EtcdSurfaceContext,
  key: EtcdBytes,
  { expected, bytes }: Pick<UploadWholeRequest, "expected" | "bytes">,
): Promise<UploadAnswerOf<"whole">> {
  const compared = comparedRevision(expected);
  const { stored } = await read(client, context, key);
  if ((stored?.modRevision ?? NO_REVISION) !== compared) return { changed: true };
  const refused = storedRefusal(key, stored);
  if (refused !== undefined) throw new RefusedBeforeSendError(refused);

  let answer: EtcdTxnResponse;
  try {
    answer = await client.txn(
      {
        compare: [{ key, target: "mod", result: "equal", operand: compared }],
        // etcd refuses to keep the lease of a key that is not there.
        success: [{ op: "put", request: { key, value: bytes, ignoreLease: stored !== undefined } }],
        failure: [],
      },
      { signal: context.signal, deadline: context.deadline },
    );
  } catch (error) {
    if (!(error instanceof EtcdError)) throw error;
    if (writeNotApplied(error)) {
      const range = typedKey(key, "command-line");
      throw toProviderError(error, surfaceErrorContext(context, "upload", { write: true, range }));
    }
    return unanswered(client, context, key, compared, error);
  }
  if (!answer.succeeded) return { changed: true };
  if (stored === undefined) return { size: bytes.length, notices: [] };
  // The write is the revision after the last one that still held the old value.
  const before = String(BigInt(answer.header.revision) - BigInt(1));
  return { size: bytes.length, notices: [oldValueAt("it replaced", before), ...keptLease(stored)] };
}
