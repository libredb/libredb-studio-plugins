/**
 * The tree: the streams this sign-in may read, each with the fields of its messages. Graylog lists the fields of the
 * indices a stream is stored in, so one may be listed that no message of the stream has.
 */
import type {
  ColumnSchema,
  KindCount,
  ObjectDetail,
  ObjectDetailBatch,
  TreeListAnswer,
} from "@libredb/provider-sdk/calls";
import { uniqueFieldNames } from "@libredb/provider-sdk/rows";
import { isObject, objectsOf } from "./answer";
import type { Send } from "./client";
import { byCodePoint, inColumnOrder } from "./columns";
import { GraylogError, notGraylog } from "./errors";
import { isStreamId, streamOf } from "./functions";
import { shownSentence } from "./shown";

const MAX_STREAMS = 10_000;
/** The most streams described at once: each is a request of its own. */
const MAX_DESCRIBED = 50;
const MAX_TITLE = 200;
/** The signs of an id that tell two streams of one title apart. */
const ID_SHOWN = 6;
const TOO_MANY = "This sign-in may read more than 10,000 streams, more than the tree lists.";

export interface Stream {
  readonly id: string;
  /** Its title, with a part of its id where another stream has the same. */
  readonly name: string;
  readonly paused: boolean;
}

function titleOf(title: unknown): string {
  if (typeof title !== "string") throw notGraylog();
  const shown = shownSentence(title);
  return shown.length > MAX_TITLE ? `${shown.slice(0, MAX_TITLE).toWellFormed()}...` : shown;
}

/** The streams this sign-in may read, by title. */
export async function listStreams(send: Send): Promise<readonly Stream[]> {
  const { data } = await send({ route: "streams" });
  if (!isObject(data) || !Array.isArray(data.streams)) throw notGraylog();
  const streams = objectsOf(data.streams).map(({ id, title, disabled }) => {
    if (!isStreamId(id)) throw notGraylog();
    return { id, title: titleOf(title), paused: disabled === true };
  });
  if (streams.length > MAX_STREAMS) throw new GraylogError("byte-budget-refusal", TOO_MANY);
  const times = new Map<string, number>();
  for (const { title } of streams) times.set(title, (times.get(title) ?? 0) + 1);
  return streams
    .map(({ id, title, paused }) => ({
      id,
      name: times.get(title) === 1 ? title : `${title} (${id.slice(-ID_SHOWN)})`,
      paused,
    }))
    .sort((a, b) => byCodePoint(a.name, b.name));
}

export async function treeStreams(send: Send): Promise<TreeListAnswer["objects"]> {
  const streams = await listStreams(send);
  return streams.map(({ id, name, paused }) => ({
    path: [id],
    name,
    kind: "stream",
    ...(paused ? { status: "paused" } : {}),
  }));
}

export async function countStreams(send: Send): Promise<Readonly<Record<"stream", KindCount>>> {
  return { stream: { count: (await listStreams(send)).length } };
}

const TYPE = /^[a-z]{1,20}$/;
/** What the server writes of a field that is of one type in one index and of another in the next. */
const SEVERAL_TYPES = "compound(";

function typeOf(type: unknown): string {
  const name = isObject(type) ? type.type : undefined;
  if (typeof name !== "string") throw notGraylog();
  if (name.startsWith(SEVERAL_TYPES)) return "mixed";
  return TYPE.test(name) ? name : "unknown";
}

/** The fields of a stream as the columns of a result over its messages, named as the result names them. */
async function describe(send: Send, id: string): Promise<ObjectDetail> {
  const { data } = await send({ route: "fields", body: { streams: [id] } });
  if (!Array.isArray(data)) throw notGraylog();
  const types = new Map(
    objectsOf(data).map(({ name, type }) => {
      if (typeof name !== "string") throw notGraylog();
      return [name, typeOf(type)];
    }),
  );
  const fields = inColumnOrder(types.keys());
  const names = uniqueFieldNames(["time", "line", ...fields]);
  const columns: readonly ColumnSchema[] = names.map((name, at) => ({
    name,
    type: at === 0 ? "date" : at === 1 ? "string" : (types.get(fields[at - 2] as string) as string),
    nullable: at > 0,
    isPrimary: false,
  }));
  return { path: [id], columns, indexes: [], foreignKeys: [] };
}

export const describeOne = (send: Send, path: readonly string[]): Promise<ObjectDetail> =>
  describe(send, streamOf(path));

export async function describeAll(send: Send, asked = MAX_DESCRIBED): Promise<ObjectDetailBatch> {
  const limit = Math.min(asked, MAX_DESCRIBED);
  const streams = await listStreams(send);
  const details: ObjectDetail[] = [];
  for (const { id } of streams.slice(0, limit)) {
    // oxlint-disable-next-line no-await-in-loop -- one behind the other, so a tree leaves the searches their sockets.
    details.push(await describe(send, id));
  }
  return {
    details,
    ...(streams.length > limit ? { truncated: { limit, reason: `The first ${limit} by title are described.` } } : {}),
  };
}
