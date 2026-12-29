/** The messages a server of the protocol sends, for the test's own server. */
import { int32, message } from "../../src/wire";

const int16 = (value: number): Buffer => {
  const bytes = Buffer.alloc(2);
  bytes.writeInt16BE(value);
  return bytes;
};
const zeroEnded = (text: string): Buffer => Buffer.from(`${text}\0`);

/** A column by its name, the number of its type and its type modifier. */
export type Col = readonly [name: string, oid?: number, modifier?: number];

const VARCHAR = 1043;

export const columns = (cols: readonly Col[]): Buffer =>
  message(
    "T",
    int16(cols.length),
    ...cols.map(([name, oid = VARCHAR, modifier = -1]) =>
      Buffer.concat([zeroEnded(name), int32(0), int16(0), int32(oid), int16(-1), int32(modifier), int16(0)]),
    ),
  );

export const row = (cells: readonly (string | null)[]): Buffer =>
  message(
    "D",
    int16(cells.length),
    ...cells.map((cell) =>
      cell === null ? int32(-1) : Buffer.concat([int32(Buffer.byteLength(cell)), Buffer.from(cell)]),
    ),
  );

const report = (letter: string, fields: Record<string, string>): Buffer =>
  message(
    letter,
    ...Object.entries(fields).map(([name, text]) => Buffer.concat([Buffer.from(name), zeroEnded(text)])),
    Buffer.alloc(1),
  );

export const failure = (code: string, text: string, more: Record<string, string> = {}): Buffer =>
  report("E", { S: "ERROR", C: code, M: text, F: "/home/x.c", L: "1", ...more });

export const notice = (text: string): Buffer => report("N", { S: "NOTICE", C: "00000", M: text });

export const parameter = (name: string, value: string): Buffer => message("S", zeroEnded(name), zeroEnded(value));
export const complete = (tag: string): Buffer => message("C", zeroEnded(tag));
export const wants = (code: number, ...more: readonly Buffer[]): Buffer => message("R", int32(code), ...more);
export const key = (pid: number, secret: number): Buffer => message("K", int32(pid), int32(secret));
export const ready = (status: string): Buffer => message("Z", Buffer.from(status));

export const PARSED = message("1");
export const BOUND = message("2");
export const NO_COLUMNS = message("n");
export const SUSPENDED = message("s");
export const EMPTY = message("I");
