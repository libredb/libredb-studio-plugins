/**
 * The call of a query, in the server's own read-only transaction: `single_use`, `read_only`, `strong`. The package's
 * own reads and the user's queries both begin here. One that is known to be a read is sent once more where the server
 * could not be reached or no longer knew the session, before anything of an answer had come; any other goes out once.
 */
import type { CallTime, PartStream, SpannerClient } from "./client";
import { SpannerError } from "./errors";
import type { Part, ResultBudget } from "./part-decoder";
import { CODE, isDefinite } from "./refusals";
import type { Session, Sessions, SessionUse } from "./sessions";
import { pause } from "./wait";

const AGAIN_MS = 250;

export interface QueryCall {
  readonly client: SpannerClient;
  readonly sessions: Sessions;
  readonly use: SessionUse;
  readonly sql: string;
  /** Texts by the name of their parameter; null for one that is not given. */
  readonly params?: Readonly<Record<string, string | null>>;
  readonly time: CallTime;
  readonly budget: ResultBudget;
  readonly isRead: boolean;
}

export interface BegunQuery {
  readonly session: Session;
  readonly stream: PartStream;
  readonly first: Part | undefined;
}

/** The session a query holds, for whoever ends it. */
export interface Holder {
  session?: Session | undefined;
  stream?: PartStream | undefined;
}

function requestOf({ sql, params }: QueryCall, session: Session) {
  const names = Object.entries(params ?? {});
  return {
    session: session.name,
    sql,
    transaction: { single_use: { read_only: { strong: true } } },
    ...(names.length === 0
      ? {}
      : {
          params: {
            fields: Object.fromEntries(
              names.map(([name, value]) => [name, value === null ? { nullValue: 0 } : { stringValue: value }]),
            ),
          },
          param_types: Object.fromEntries(names.map(([name]) => [name, { code: "STRING" as const }])),
        }),
  } as const;
}

/**
 * Lets go of what a failed query held: the session is given back where the server itself refused the query, and
 * deleted where the query may still run.
 */
export function letGo(sessions: Sessions, holder: Holder, error: unknown): void {
  const { session, stream } = holder;
  holder.session = undefined;
  stream?.cancel();
  if (session === undefined) return;
  if (error instanceof SpannerError && error.facts.sessionGone === true) sessions.forget(session);
  else if (isDefinite(error)) sessions.release(session);
  else void sessions.drop(session);
}

/** Sends the query and waits for the first part of its answer. `holder` has the session it holds, also when it fails. */
export async function beginQuery(call: QueryCall, holder: Holder): Promise<BegunQuery> {
  const { client, sessions, use, time, budget, isRead } = call;
  const attempt = async (renewed: boolean, repeated: boolean): Promise<BegunQuery> => {
    const session = holder.session ?? (await sessions.take(use, time));
    holder.session = session;
    time.signal.throwIfAborted();
    const stream = client.stream(requestOf(call, session), time, budget);
    holder.stream = stream;
    try {
      return { session, stream, first: await stream.read() };
    } catch (error) {
      if (time.signal.aborted || !(error instanceof SpannerError) || !isRead) throw error;
      if (error.facts.sessionGone === true && !renewed) {
        sessions.forget(session);
        holder.session = undefined;
        return attempt(true, repeated);
      }
      if (error.facts.code !== CODE.UNAVAILABLE || repeated) throw error;
      await pause(AGAIN_MS, time.signal);
      time.signal.throwIfAborted();
      return attempt(renewed, true);
    }
  };
  return attempt(false, false);
}
