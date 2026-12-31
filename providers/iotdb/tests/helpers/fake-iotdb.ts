/**
 * A server in the place of IoTDB: it signs a user in, answers each statement what a test hands it, part by part, and
 * lists the statements that have not answered, so a stop finds and ends them as the server does.
 */
import { type AddressInfo, createServer, type Server, type Socket } from "node:net";
import { createServer as createTlsServer, type TlsOptions } from "node:tls";
import { PASSWORD, USER } from "./credentials";
import {
  encodeBlock,
  exception,
  type FakeColumn,
  type Fields,
  framed,
  type ReadFields,
  readMessage,
  renumbered,
  reply,
  type Wire,
} from "./wire";

export interface Failure {
  readonly code: number;
  readonly message: string;
}

/** A part of a result: its blocks, each the rows or the bytes of one, or how the reading ends instead. */
export type FakePart =
  readonly (readonly (readonly unknown[])[] | Buffer)[] | Failure | "running" | "silent" | "broken";

export interface FakeRows {
  readonly columns: readonly FakeColumn[];
  /** Whether each row has a time of its own, which is the first cell of a row then. */
  readonly timed?: boolean;
  readonly parts: Iterable<FakePart>;
}

/** The bodies of the replies a real server gave to a statement and to each request for a part of its result. */
export interface Replayed {
  readonly replies: readonly Buffer[];
}

/** "running" answers only once the statement was ended; "silent" never does; "broken" closes the socket. */
export type FakeAnswer = FakeRows | Replayed | Failure | "done" | "running" | "silent" | "broken";

export interface FakeSession {
  /** What the sign-in held: the arguments of `openSession`. */
  readonly signIn: ReadFields;
  readonly statements: string[];
  /** The name of each call, in the order they came. */
  readonly calls: string[];
  /** The rows each part was asked to have at the least, the first of a statement among them. */
  readonly fetchSizes: number[];
  /** How long each statement was allowed to take. */
  readonly times: number[];
  readonly socket: Socket;
}

interface Running {
  readonly session: FakeSession;
  readonly sql: string;
  readonly answer: (failure: Failure) => void;
}

export interface FakeIotdb {
  readonly port: number;
  readonly sessions: FakeSession[];
  /** The statements that have not answered, by the id the server lists each under. */
  readonly running: Map<string, Running>;
  /** Every statement so far, in the order it came, without the mark of a run. */
  statements(): string[];
  /** How many sockets are open. */
  open(): number;
  close(): Promise<void>;
}

export interface FakeOptions {
  /** What a statement answers, without the mark of a run; undefined for the server's own words on it. */
  readonly answer?: (sql: string, session: FakeSession) => FakeAnswer | undefined | Promise<FakeAnswer | undefined>;
  readonly version?: string;
  /** How a sign-in ends; undefined where the user and the password decide. */
  readonly signIn?: (args: ReadFields) => Failure | "silent" | "broken" | { readonly raw: Buffer } | undefined;
  readonly precision?: string | null;
  /** What KILL QUERY answers instead of ending the statement. */
  readonly kill?: Failure;
  readonly list?: Failure;
  /** How many lookups find nothing before the first that does. */
  readonly hiddenFor?: number;
  readonly queryId?: string;
  readonly tls?: TlsOptions;
  /** The names of the two columns a stop reads, which the models spell differently. */
  readonly spelling?: "camel" | "snake";
}

/** The number a session's statements go under, which each request for a part states again. */
const STATEMENT_ID = BigInt(11);
const SUCCESS: Failure = { code: 200, message: "" };
export const KILLED: Failure = { code: 715, message: "Query was killed" };
const text = (name: string): FakeColumn => ({ name, type: "TEXT" });

/** A result of texts in one part. */
export const texts = (names: readonly string[], rows: readonly (readonly (string | null)[])[]): FakeRows => ({
  columns: names.map(text),
  parts: [[rows]],
});

const status = ({ code, message }: Failure): Wire => ({
  struct: { 1: { i32: code }, ...(message === "" ? {} : { 2: { string: message } }) },
});

/** The place of each column in a block, -1 for the time a row has of its own. */
const placesOf = ({ columns, timed }: FakeRows): readonly number[] =>
  columns.map((_, at) => (timed === true ? at - 1 : at));

function blockOf({ columns, timed }: FakeRows, rows: readonly (readonly unknown[])[] | Buffer): Buffer {
  if (Buffer.isBuffer(rows)) return rows;
  if (timed !== true) return encodeBlock(columns, rows);
  return encodeBlock(
    columns.slice(1),
    rows.map((row) => row.slice(1)),
    { times: rows.map((row) => row[0] as number) },
  );
}

/** Reads the frames a client sends. */
function clientFrames(onBody: (body: Buffer) => void): (chunk: Buffer) => void {
  let kept: Buffer = Buffer.alloc(0);
  return (chunk) => {
    kept = kept.length === 0 ? chunk : Buffer.concat([kept, chunk]);
    while (kept.length >= 4 && kept.length >= 4 + kept.readInt32BE(0)) {
      const end = 4 + kept.readInt32BE(0);
      const body = kept.subarray(4, end);
      kept = kept.subarray(end);
      onBody(body);
    }
  };
}

export async function fakeIotdb(options: FakeOptions = {}): Promise<FakeIotdb> {
  const { version = "2.0.12", precision = "ms", spelling = "camel" } = options;
  const sessions: FakeSession[] = [];
  const running = new Map<string, Running>();
  const sockets = new Set<Socket>();
  let hidden = options.hiddenFor ?? 0;
  let last = 0;

  const own = (sql: string): FakeAnswer => {
    if (sql === "SHOW VERSION") return texts(["Version", "BuildInfo"], [[version, "0123abc"]]);
    if (sql === "SHOW VARIABLES") return texts(["Variable", "Value"], [["TimestampPrecision", precision ?? "ms"]]);
    if (sql === "SHOW QUERIES") {
      if (options.list !== undefined) return options.list;
      hidden -= 1;
      const [id, statement] = spelling === "camel" ? ["QueryId", "Statement"] : ["query_id", "statement"];
      const rows = hidden < 0 ? [...running].map(([key, { sql: running_ }]) => [key, running_]) : [];
      return texts([id!, statement!], [...rows, ["20260101_000000_00009_1", sql]]);
    }
    const killed = /^KILL QUERY '(.*)'$/.exec(sql)?.[1];
    if (killed !== undefined) {
      if (options.kill !== undefined) return options.kill;
      const found = running.get(killed);
      if (found === undefined) return { code: 714, message: "No such query" };
      running.delete(killed);
      found.answer(KILLED);
      return "done";
    }
    return { code: 700, message: `line 1:0 mismatched input '${sql.slice(0, 20)}'` };
  };

  const serve = (socket: Socket): void => {
    sockets.add(socket);
    socket.on("error", () => {});
    let session: FakeSession | undefined;
    socket.on("close", () => {
      sockets.delete(socket);
      for (const [id, { session: owner }] of running) if (owner === session) running.delete(id);
    });
    const send = (body: Buffer): void => {
      if (!socket.destroyed) socket.write(framed(body));
    };
    const results = new Map<bigint, () => IteratorResult<FakePart | Buffer> & { more: boolean }>();

    /** Hands the parts on one after another, each with whether another one follows. */
    const partsOf = <T>(parts: Iterable<T>) => {
      const iterator = parts[Symbol.iterator]();
      let ahead = iterator.next();
      return () => {
        const now = ahead;
        ahead = iterator.next();
        return { ...now, more: ahead.done !== true };
      };
    };

    /** Answers one part of a result; `about` is what the reply of the first one holds beside it. */
    const answerPart = (
      { name, sequence, sql }: { readonly name: string; readonly sequence: number; readonly sql: string },
      rows: FakeRows,
      next: ReturnType<typeof partsOf<FakePart>>,
      about: Fields,
    ): void => {
      const { value, more } = next();
      const part: FakePart = value ?? [];
      const answer = (fields: Fields): void => send(reply(name, sequence, { 0: { struct: fields } }));
      if (part === "silent") return;
      if (part === "broken") return void socket.destroy();
      if (part === "running") {
        last += 1;
        const id = options.queryId ?? `20260101_000000_${String(last).padStart(5, "0")}_1`;
        running.set(id, { session: session!, sql, answer: (failure) => answer({ 1: status(failure) }) });
        return;
      }
      if ("code" in part) return answer({ 1: status(part) });
      const isFirst = name === "executeStatementV2";
      answer({
        1: status(SUCCESS),
        ...about,
        ...(isFirst ? {} : { 2: { bool: part.length > 0 } }),
        [isFirst ? 13 : 6]: { strings: part.map((block) => blockOf(rows, block)) },
        [isFirst ? 14 : 7]: { bool: more },
      });
    };

    const execute = async (sequence: number, args: ReadFields): Promise<void> => {
      const name = "executeStatementV2";
      const sent = String(args[2]);
      const sql = sent.trimEnd();
      session!.statements.push(sql);
      session!.fetchSizes.push(args[4] as number);
      session!.times.push(Number(args[5]));
      const answer = (await options.answer?.(sql, session!)) ?? own(sql);
      const about = { name, sequence, sql: sent };
      if (answer === "done") return send(reply(name, sequence, { 0: { struct: { 1: status(SUCCESS) } } }));
      if (typeof answer === "string") {
        return answerPart(about, { columns: [], parts: [] }, partsOf<FakePart>([answer]), {});
      }
      if ("code" in answer) return send(reply(name, sequence, { 0: { struct: { 1: status(answer) } } }));
      if ("replies" in answer) {
        const [first, ...others] = answer.replies;
        const id = (readMessage(first!).args[0] as ReadFields | undefined)?.[2];
        if (typeof id === "bigint") results.set(id, partsOf<Buffer>(others));
        return send(renumbered(first!, sequence));
      }
      last += 1;
      const id = BigInt(last);
      const next = partsOf(answer.parts);
      results.set(id, next);
      columnsById.set(id, answer);
      answerPart(about, answer, next, {
        2: { i64: id },
        3: { strings: answer.columns.map((column) => column.name) },
        5: { bool: true },
        6: { strings: answer.columns.map(({ type }) => type) },
        17: { numbers: placesOf(answer) },
      });
    };
    const columnsById = new Map<bigint, FakeRows>();

    const onBody = (body: Buffer): void => {
      const { name, sequence, args } = readMessage(body);
      const request = args[1] as ReadFields;
      const done = (fields: Fields): void => send(reply(name, sequence, { 0: { struct: fields } }));
      session?.calls.push(name);
      switch (name) {
        case "openSession": {
          session = { signIn: request, statements: [], calls: [name], fetchSizes: [], times: [], socket };
          sessions.push(session);
          const isKnown = String(request[3]) === USER && String(request[4]) === PASSWORD;
          const how =
            options.signIn?.(request) ?? (isKnown ? SUCCESS : { code: 801, message: "Authentication failed" });
          if (how === "silent") return;
          if (how === "broken") return void socket.destroy();
          if ("raw" in how) return void socket.write(how.raw);
          return done({
            1: status(how),
            2: { i32: 2 },
            ...(how.code === 200 ? { 3: { i64: 77 } } : {}),
            ...(precision === null ? {} : { 4: { map: { timestamp_precision: precision } } }),
          });
        }
        case "requestStatementId":
          return send(reply(name, sequence, { 0: { i64: STATEMENT_ID } }));
        case "executeStatementV2":
          return void execute(sequence, request);
        case "fetchResultsV2": {
          session!.fetchSizes.push(request[3] as number);
          if (request[7] !== STATEMENT_ID) return done({ 1: status({ code: 301, message: "no such statement" }) });
          const id = request[4] as bigint;
          const next = results.get(id);
          const rows = columnsById.get(id);
          if (next === undefined) return done({ 1: status({ code: 301, message: "no such result" }) });
          if (rows === undefined) return send(renumbered(next().value as Buffer, sequence));
          const about = { name, sequence, sql: String(request[2]) };
          return answerPart(about, rows, next as ReturnType<typeof partsOf<FakePart>>, {});
        }
        case "closeOperation":
        case "closeSession":
          return send(reply(name, sequence, { 0: status(SUCCESS) }));
        default:
          return send(exception(name, sequence, `Invalid method name: '${name}'`, 1));
      }
    };
    socket.on("data", clientFrames(onBody));
  };

  const server: Server = options.tls === undefined ? createServer(serve) : createTlsServer(options.tls, serve);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    port: (server.address() as AddressInfo).port,
    sessions,
    running,
    statements: () => sessions.flatMap(({ statements }) => statements),
    open: () => sockets.size,
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        for (const socket of sockets) socket.destroy();
      }),
  };
}
