/**
 * The state of the storage behind Graylog. A search that could not read a part of it is answered like any other: with
 * no error and without the messages of that part. The state is the one sign of it, so it is asked for with every read.
 */
import { isObject } from "./answer";
import type { Send } from "./client";
import { notGraylog } from "./errors";

const STATUSES = ["green", "yellow", "red"] as const;

export interface StorageState {
  readonly status: (typeof STATUSES)[number];
  /** The parts that have no place to be in. */
  readonly unassigned: number | undefined;
}

export async function readStorage(send: Send): Promise<StorageState> {
  const { data } = await send({ route: "storage" });
  const { status: said, shards } = isObject(data) ? data : {};
  const status = STATUSES.find((each) => each === said);
  if (status === undefined) throw notGraylog();
  const { unassigned } = isObject(shards) ? shards : {};
  return { status, unassigned: Number.isSafeInteger(unassigned) ? (unassigned as number) : undefined };
}

/** What a read has to say of the storage, undefined where nothing. It never fails: a read does not end with it. */
export type StorageWord = "red" | "unknown" | undefined;

export async function storageWord(send: Send): Promise<StorageWord> {
  try {
    // Yellow is a copy that is missing, and every message is still there.
    return (await readStorage(send)).status === "red" ? "red" : undefined;
  } catch {
    return "unknown";
  }
}
