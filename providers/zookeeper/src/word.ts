/**
 * What a server says of itself in the answer to `srvr`, the one word of its older text protocol this package sends
 * (connection.ts). The server answers it before any sign-in, so it tells why a connection was closed without an answer
 * as well as the version and the figures of the overview.
 */

export interface ServerState {
  /** The release alone, without the build behind it. */
  readonly version?: string;
  readonly mode?: string;
  readonly zxid?: string;
  readonly latencyAvg?: number;
  readonly latencyMax?: number;
  readonly received?: number;
  readonly sent?: number;
  readonly connections?: number;
  readonly outstanding?: number;
  readonly nodes?: number;
}

export const READS_ONLY =
  "This server has no contact with a majority of its ensemble and serves only read-only clients. Studio does not use that mode.";
const NOT_SERVING = "This server is up and serves no request now: it has no contact with a majority of its ensemble.";
/** Where the server holds as many connections of an address as it takes, it answers `srvr` to none of them either. */
export const UNANSWERED =
  "The server closed the connection without an answer. It may hold too many connections from this address (maxClientCnxns), or need TLS or another port.";

const VERSION = /^Zookeeper version: (\d{1,9}\.\d{1,9}\.\d{1,9})/m;
const LATENCY = /^Latency min\/avg\/max: \d{1,15}\/(\d{1,15}(?:\.\d{1,9})?)\/(\d{1,15})$/m;
const NUMBERS = {
  received: /^Received: (\d{1,15})$/m,
  sent: /^Sent: (\d{1,15})$/m,
  connections: /^Connections: (\d{1,15})$/m,
  outstanding: /^Outstanding: (\d{1,15})$/m,
  nodes: /^Node count: (\d{1,15})$/m,
} as const;
const ZXID = /^Zxid: (0x[0-9a-f]{1,16})$/m;
const MODE = /^Mode: ([a-z-]{1,32})$/m;

/** The figures of an answer to `srvr`; a line that is missing leaves its member out. */
export function readState(answer: string, secretForms: readonly string[]): ServerState {
  /** A word of the server's, unless it holds a form of the sign-in. */
  const word = (pattern: RegExp): string | undefined => {
    const found = pattern.exec(answer)?.[1];
    return found === undefined || secretForms.some((form) => form !== "" && found.includes(form)) ? undefined : found;
  };
  const [version, mode, zxid, latency] = [word(VERSION), word(MODE), word(ZXID), LATENCY.exec(answer)];
  const numbers = Object.entries(NUMBERS).flatMap(([name, pattern]) => {
    const digits = pattern.exec(answer)?.[1];
    return digits === undefined ? [] : [[name, Number(digits)]];
  });
  return {
    ...(version === undefined ? {} : { version }),
    ...(mode === undefined ? {} : { mode }),
    ...(zxid === undefined ? {} : { zxid }),
    ...(latency === null ? {} : { latencyAvg: Number(latency[1]), latencyMax: Number(latency[2]) }),
    ...(Object.fromEntries(numbers) as Partial<Record<keyof typeof NUMBERS, number>>),
  };
}

/** Why a server that answers `srvr` with `answer` closed a connection without a word. */
export function reasonOf(answer: string): string {
  if (answer.startsWith("This ZooKeeper instance is not currently serving requests")) return NOT_SERVING;
  return /^READ-ONLY mode/m.test(answer) ? READS_ONLY : UNANSWERED;
}
