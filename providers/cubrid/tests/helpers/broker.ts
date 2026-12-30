/**
 * A CUBRID broker in the test process: it greets, signs in, reads and runs what the test's script says of each
 * statement, and signals a process the way the server does. It records every request, every signal and every socket.
 */
import { type AddressInfo, connect, createServer, type Server, type Socket } from "node:net";
import { createServer as createTlsServer } from "node:tls";
import { PASSWORD } from "./endpoint";
import {
  answerOf,
  CHARSET,
  errorOf,
  executed,
  fetched,
  int,
  prepared,
  readRequest,
  type ReceivedRequest,
  rowsOf,
  sized,
  text,
  TYPE,
  type WireCell,
  type WireColumn,
  type WireError,
} from "./wire";

/** What a statement comes to. */
export interface Script {
  /** The server's number for its kind: a SELECT where absent. */
  readonly type?: number;
  readonly columns?: readonly WireColumn[];
  readonly rows?: readonly (readonly WireCell[])[];
  /** The number of rows the answer states, where it is not the number there are. */
  readonly total?: number;
  readonly pageRows?: number;
  readonly prepareError?: WireError;
  readonly error?: WireError;
  readonly more?: boolean;
  /** How long PREPARE and EXECUTE take in milliseconds, unless they are signalled. */
  readonly preparesFor?: number;
  readonly runsFor?: number;
  /** Whether the process hears a signal. */
  readonly deaf?: boolean;
}

/** What is done with a request: the bytes of an answer's body, nothing, or the end of the socket. */
export type Reply = Buffer | "hold" | "close";

export interface BrokerOptions {
  script?(statement: string, session: number): Script | undefined;
  /** Asked first of every request behind the sign-in; undefined leaves it to the broker. */
  intercept?(request: ReceivedRequest, session: number): Reply | undefined;
  readonly tls?: { readonly cert: string; readonly key: string };
  readonly password?: string;
  /** What is done with the ten bytes a connection starts with: a number is the broker's answer. */
  readonly greeting?: number | Reply;
  /** Whether it is the port another broker hands its clients over to, where nothing comes before the sign-in. */
  readonly handedOver?: boolean;
  readonly signIn?: Reply;
  readonly protocol?: number;
  /** What the server says of itself: version, encoding, whether its two settings are the default, and the user. */
  readonly facts?: Partial<Facts>;
  /** How long each request and each answer is on its way. */
  readonly slowBy?: number;
  /** How a signal is answered, and how long after it the process gets it. */
  readonly signal?: { readonly answer?: Reply; readonly reachesAfter?: number };
}

interface Facts {
  readonly version: string;
  readonly charset: string;
  readonly backslashes: number;
  readonly quotes: string;
  readonly user: string;
}

export interface Broker {
  readonly port: number;
  /** Every request behind the sign-in, with the number of its connection, but for those of the opening. */
  readonly requests: (ReceivedRequest & { readonly session: number })[];
  /** What each connection signed in with: database, user, password. */
  readonly signIns: (readonly string[])[];
  /** The first bytes of each connection. */
  readonly greetings: string[];
  readonly signals: { readonly answered: number; readonly text: string; readonly sinceRequest: number }[];
  readonly connections: { made: number; open: number };
  /** The statements that were read, in order. */
  statements(): string[];
  /** The numbers of the functions a connection asked for behind its opening. */
  functions(session?: number): number[];
  /** Sends `bytes` on every connection, asked for or not. */
  push(bytes: Buffer): void;
  /** Ends every connection of a client, as a broker does that needs its process. */
  drop(): Promise<void>;
  /** Settles once no connection is open. */
  idle(): Promise<void>;
  stop(): Promise<void>;
}

const SIGNALLED = 9_000;
const NOBODY = -1_019;
const INTERRUPTED: WireError = { code: -4, message: "Has been interrupted." };
const FACTS: Facts = { version: "11.4.7.1995.1a2b3c4", charset: "utf8", backslashes: 2, quotes: "1", user: "ALICE" };

/** One process of the broker, which serves one connection. */
interface Process {
  readonly id: number;
  /** The request it works on and when it came, where it works on one. */
  busy: { readonly text: string; readonly since: number; readonly interrupt: (() => void) | undefined } | undefined;
  handles: Map<number, { readonly script: Script; readonly text: string }>;
  /** A signal that came while it did nothing, which the next request gets. */
  late: boolean;
}

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const listen = async (server: Server): Promise<number> => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return (server.address() as AddressInfo).port;
};

export async function startBroker(options: BrokerOptions = {}): Promise<Broker> {
  const facts = { ...FACTS, ...options.facts };
  const requests: Broker["requests"] = [];
  const signIns: (readonly string[])[] = [];
  const greetings: string[] = [];
  const signals: Broker["signals"] = [];
  const connections = { made: 0, open: 0 };
  const sockets = new Set<Socket>();
  const processes = new Map<number, Process>();
  let idle = Promise.withResolvers<void>();
  const slow = options.slowBy ?? 0;

  const opening: Script = {
    columns: ["version()", "charset('x')", "char_length", "cast", "current_user"].map((name, index) => ({
      name,
      type: index === 2 ? TYPE.integer : TYPE.varchar,
      charset: CHARSET.utf8,
    })),
    rows: [[facts.version, facts.charset, facts.backslashes, facts.quotes, facts.user]],
  };

  /** Works for `ms`, or until it is signalled where it hears that. */
  async function work(process: Process, text: string, ms: number, deaf: boolean): Promise<boolean> {
    if (process.late) {
      process.late = false;
      return false;
    }
    const interrupted = Promise.withResolvers<void>();
    let ended = false;
    const interrupt = (): void => {
      if (deaf) return;
      ended = true;
      interrupted.resolve();
    };
    process.busy = { text, since: performance.now(), interrupt };
    if (ms > 0) await Promise.race([wait(ms), interrupted.promise]);
    return !ended;
  }

  async function serve(process: Process, request: ReceivedRequest): Promise<Buffer> {
    const [handle = 0, from = 1] = request.args.slice(0, 2).map((arg) => (arg.length === 4 ? arg.readInt32BE() : 0));
    if (request.fn === 2) {
      const isOpening = request.text.startsWith("SELECT VERSION(), CHARSET(");
      const script = isOpening ? opening : (options.script?.(request.text, process.id) ?? {});
      const { prepareError, preparesFor = 0, deaf = false, type = 21 } = script;
      if (!(await work(process, request.text, preparesFor, deaf))) return errorOf(INTERRUPTED);
      if (prepareError !== undefined) return errorOf(prepareError);
      const id = process.handles.size + 1;
      process.handles.set(id, { script, text: request.text });
      return prepared(type, columnsOf(script), id);
    }
    const held = process.handles.get(handle);
    if (request.fn === 3) {
      if (held === undefined) return errorOf({ code: -10_012, message: "", from: -1 });
      const { script } = held;
      const { runsFor = 0, deaf = false, error, type = 21, more = false } = script;
      if (!(await work(process, held.text, runsFor, deaf))) return errorOf(INTERRUPTED);
      if (error !== undefined) return errorOf(error);
      const rows = rowsIn(script);
      const total = script.total ?? rows.length;
      const pageRows = script.pageRows ?? 100;
      const fetches = request.args[5]?.[0] === 1;
      const page = fetches ? rowsOf(rows.slice(0, pageRows), 1, pageRows >= rows.length) : undefined;
      return executed({ type, total, more, ...(page === undefined ? {} : { page }) });
    }
    if (request.fn === 8) {
      if (held === undefined) return errorOf({ code: -10_012, message: "", from: -1 });
      const rows = rowsIn(held.script);
      const pageRows = held.script.pageRows ?? 100;
      const last = from - 1 + pageRows >= rows.length;
      return fetched(rows.slice(from - 1, from - 1 + pageRows), from, last);
    }
    if (request.fn === 15)
      return (await work(process, "", 0, false)) ? Buffer.concat([int(0), text("11.4")]) : errorOf(INTERRUPTED);
    return int(0);
  }

  function signalled(bytes: Buffer): Buffer | "hold" | "close" {
    const process = processes.get(bytes.readInt32BE(2));
    const { answer, reachesAfter = 0 } = options.signal ?? {};
    const busy = process?.busy;
    const answered = busy === undefined ? NOBODY : SIGNALLED;
    signals.push({
      answered,
      text: busy?.text ?? "",
      sinceRequest: busy === undefined ? 0 : performance.now() - busy.since,
    });
    if (process !== undefined && busy !== undefined) {
      const reach = (): void => {
        if (process.busy === undefined) process.late = true;
        else process.busy.interrupt?.();
      };
      if (reachesAfter === 0) reach();
      else setTimeout(reach, reachesAfter);
    }
    return answer ?? int(answered);
  }

  function track(socket: Socket): void {
    connections.open += 1;
    sockets.add(socket);
    socket.on("error", () => {});
    socket.on("close", () => {
      connections.open -= 1;
      sockets.delete(socket);
      if (connections.open === 0) {
        idle.resolve();
        idle = Promise.withResolvers<void>();
      }
    });
  }

  /** Reads as many bytes as it is asked for, one read after another; rejects at the end of the socket. */
  function readerOf(socket: Socket): {
    until<T>(parse: (bytes: Buffer) => { value: T; rest: Buffer } | undefined): Promise<T>;
  } {
    let held = Buffer.alloc(0);
    let wake: (() => void) | undefined;
    let over = false;
    socket.on("data", (chunk: Buffer) => {
      held = Buffer.concat([held, chunk]);
      wake?.();
    });
    socket.on("close", () => {
      over = true;
      wake?.();
    });
    return {
      async until(parse) {
        for (;;) {
          const found = parse(held);
          if (found !== undefined) {
            held = Buffer.from(found.rest);
            return found.value;
          }
          if (over) throw new Error("the client is gone");
          // oxlint-disable-next-line no-await-in-loop -- each turn waits for the next bytes.
          await new Promise<void>((resolve) => {
            wake = resolve;
          });
        }
      },
    };
  }
  const first = (length: number) => (bytes: Buffer) =>
    bytes.length < length ? undefined : { value: Buffer.from(bytes.subarray(0, length)), rest: bytes.subarray(length) };

  /** Signs a client in and serves it until it leaves. */
  async function session(socket: Socket): Promise<void> {
    const reader = readerOf(socket);
    const login = await reader.until(first(628));
    const fields = [0, 32, 64].map((at) => {
      const field = login.subarray(at, at + 32);
      return field.subarray(0, field.indexOf(0)).toString("utf8");
    });
    signIns.push(fields);
    if (options.signIn !== undefined) return reply(socket, options.signIn);
    if (fields[2] !== (options.password ?? PASSWORD)) {
      return reply(socket, errorOf({ code: -171, message: "Incorrect or missing password." }));
    }
    const process: Process = { id: 4_000 + processes.size, busy: undefined, handles: new Map(), late: false };
    const number = processes.size + 1;
    processes.set(process.id, process);
    const info = Buffer.from([1, 1, 3, 0, 0x40 | (options.protocol ?? 12), 0xc0, 0, 0]);
    await reply(socket, Buffer.concat([int(process.id), info, int(1), Buffer.alloc(20)]));
    for (let isOpening = true; ;) {
      // oxlint-disable-next-line no-await-in-loop -- one request follows another.
      const request = await reader.until((bytes) => {
        const read = readRequest(bytes);
        return read === undefined ? undefined : { value: read.request, rest: read.rest };
      });
      // oxlint-disable-next-line no-await-in-loop -- one request follows another.
      if (slow > 0) await wait(slow);
      if (!isOpening) requests.push({ ...request, session: number });
      const intercepted = isOpening ? undefined : options.intercept?.(request, number);
      if (isOpening && request.fn === 1) isOpening = false;
      if (intercepted === "hold") continue;
      process.busy ??= { text: request.text, since: performance.now(), interrupt: undefined };
      // oxlint-disable-next-line no-await-in-loop -- one request follows another.
      const answer = intercepted ?? (await serve(process, request));
      process.busy = undefined;
      // oxlint-disable-next-line no-await-in-loop -- one request follows another.
      await reply(socket, answer);
      if (request.fn === 31) socket.end();
    }
  }

  async function reply(socket: Socket, answer: Reply): Promise<void> {
    if (slow > 0) await wait(slow);
    if (answer === "close") socket.destroy();
    else if (answer !== "hold" && !socket.destroyed) socket.write(answerOf(answer));
  }

  const inner =
    options.tls === undefined
      ? undefined
      : createTlsServer(options.tls, (socket) => void session(socket).catch(() => {}));
  inner?.on("tlsClientError", () => {});
  const innerPort = inner === undefined ? 0 : await listen(inner);

  async function greet(socket: Socket): Promise<void> {
    connections.made += 1;
    track(socket);
    if (options.handedOver === true) return session(socket);
    const bytes = await new Promise<Buffer>((resolve) => socket.once("data", resolve));
    greetings.push(
      bytes
        .subarray(0, 5)
        .toString("latin1")
        .replace(/[^A-Z][^]*$/, ""),
    );
    if (bytes.subarray(0, 2).toString() === "QC") {
      if (slow > 0) await wait(slow);
      const answer = signalled(bytes);
      if (answer === "hold") return;
      if (answer === "close") return void socket.destroy();
      return void socket.end(answer);
    }
    const { greeting = 0 } = options;
    if (greeting === "close") return void socket.destroy();
    if (greeting === "hold") return;
    if (inner !== undefined) {
      // TLS begins behind the greeting on the same socket, so the rest of it goes through a server of its own.
      const through = connect(innerPort, "127.0.0.1");
      through.on("error", () => socket.destroy());
      through.on("close", () => socket.destroy());
      socket.on("close", () => through.destroy());
      socket.pipe(through).pipe(socket);
    }
    socket.write(typeof greeting === "number" ? int(greeting) : greeting);
    if (typeof greeting === "number" && greeting < 0) return void socket.end();
    if (inner === undefined) await session(socket);
  }

  const server = createServer((socket) => void greet(socket).catch(() => {}));
  const port = await listen(server);
  return {
    port,
    requests,
    signIns,
    greetings,
    signals,
    connections,
    statements: () => requests.filter(({ fn }) => fn === 2).map((request) => request.text),
    functions: (of) => requests.filter(({ session: own }) => of === undefined || own === of).map(({ fn }) => fn),
    push(bytes) {
      for (const socket of sockets) socket.write(bytes);
    },
    async drop() {
      const { promise } = idle;
      const were = connections.open;
      for (const socket of sockets) socket.destroy();
      if (were > 0) await promise;
      // The client reads the end of its socket in a turn of its own.
      await wait(5);
    },
    idle: () => (connections.open === 0 ? Promise.resolve() : idle.promise),
    async stop() {
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => server.close(resolve));
      if (inner !== undefined) await new Promise((resolve) => inner.close(resolve));
    },
  };
}

const ONE: Script = { columns: [{ name: "1", type: TYPE.integer }], rows: [[1]] };
const isQuery = ({ type = 21 }: Script): boolean => type === 21;
const columnsOf = (script: Script): readonly WireColumn[] =>
  script.columns ?? (isQuery(script) ? (ONE.columns as readonly WireColumn[]) : []);
const rowsIn = (script: Script): readonly (readonly WireCell[])[] =>
  script.rows ??
  (isQuery(script) && script.columns === undefined ? (ONE.rows as readonly (readonly WireCell[])[]) : []);

/** An object's row of the function that lists foreign keys. */
export const foreignKeyRow = (values: readonly (string | number)[]): readonly WireCell[] =>
  values.map((value) => {
    if (typeof value === "string") return value;
    const cell = Buffer.alloc(2);
    cell.writeInt16BE(value);
    return cell;
  });

/** What the function that lists foreign keys answers before its rows are fetched. */
export function catalogResult(columns: readonly WireColumn[], rows: number, handle: number): Buffer {
  const described = columns.map(({ name, type }) =>
    Buffer.concat([Buffer.of(0x80 | CHARSET.iso, type), Buffer.alloc(2), int(0), sized(text(name))]),
  );
  return Buffer.concat([int(handle), int(rows), int(columns.length), ...described]);
}
