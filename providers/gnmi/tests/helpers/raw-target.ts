/**
 * A target of this process that answers bytes as a test writes them, for answers no gNMI encoder makes: a group, a tag
 * of five bytes, millions of empty messages. It serves Capabilities and an empty ONCE unless a test says otherwise.
 */
import { Server, ServerCredentials, type sendUnaryData } from "@grpc/grpc-js";
import { adoptServer } from "./fake-target";

export function varint(value: number): Buffer {
  const bytes: number[] = [];
  let rest = value;
  do {
    bytes.push((rest % 128) | (rest >= 128 ? 128 : 0));
    rest = Math.floor(rest / 128);
  } while (rest > 0);
  return Buffer.from(bytes);
}

/** A field that holds bytes, a text or a message. */
export function held(field: number, bytes: Uint8Array | string): Buffer {
  const inner = Buffer.from(bytes as string);
  return Buffer.concat([varint(field * 8 + 2), varint(inner.length), inner]);
}

const elem = (name: string, keys: Readonly<Record<string, string>> = {}): Buffer => {
  const pairs = Object.entries(keys).map(([key, value]) => held(2, Buffer.concat([held(1, key), held(2, value)])));
  return held(3, Buffer.concat([held(1, name), ...pairs]));
};

/** A Path of elements without keys, or of one element with some. */
export const rawPath = (names: readonly string[], keys?: Readonly<Record<string, string>>): Buffer =>
  Buffer.concat(names.map((name) => elem(name, keys)));

/** An update whose value is JSON text, or a string. */
export const rawJson = (path: Buffer, text: string): Buffer =>
  held(4, Buffer.concat([held(1, path), held(3, held(11, text))]));
export const rawString = (path: Buffer, text: string): Buffer =>
  held(4, Buffer.concat([held(1, path), held(3, held(1, text))]));

/** A notification, which is field 1 of a Get's answer and of a Subscribe's alike. */
export const rawNotification = (...parts: readonly Uint8Array[]): Buffer => held(1, Buffer.concat(parts));
export const rawPrefix = (path: Buffer): Buffer => held(2, path);

const SYNC = Buffer.from([3 * 8, 1]);
const CAPABILITIES = Buffer.concat([held(2, varint(4)), held(3, "0.10.0")]);

export interface RawScript {
  readonly capabilities?: Buffer;
  readonly get?: Buffer;
  readonly once?: readonly Buffer[];
  /** What answers the read that asks for no values. */
  readonly check?: readonly Buffer[];
}

export async function startRawTarget(script: RawScript): Promise<number> {
  const same = (bytes: Buffer): Buffer => bytes;
  const method = (name: string, stream: boolean) => ({
    path: `/gnmi.gNMI/${name}`,
    requestStream: stream,
    responseStream: stream,
    requestSerialize: same,
    requestDeserialize: same,
    responseSerialize: same,
    responseDeserialize: same,
  });
  const server = new Server({ "grpc.max_send_message_length": -1 });
  server.addService(
    { Capabilities: method("Capabilities", false), Get: method("Get", false), Subscribe: method("Subscribe", true) },
    {
      Capabilities: (_call: unknown, answer: sendUnaryData<Buffer>) =>
        answer(null, script.capabilities ?? CAPABILITIES),
      Get: (_call: unknown, answer: sendUnaryData<Buffer>) =>
        script.get === undefined ? answer({ code: 12, details: "" }) : answer(null, script.get),
      Subscribe: (call: {
        on(event: string, listener: (bytes: Buffer) => void): void;
        write(bytes: Buffer): void;
        end(): void;
      }) => {
        call.on("error", () => undefined);
        call.on("data", (request) => {
          // updates_only is field 9 of the subscription list.
          const check = request.includes(Buffer.from([9 * 8, 1]));
          for (const message of (check ? script.check : script.once) ?? [SYNC]) call.write(message);
          call.end();
        });
      },
    } as never,
  );
  return adoptServer(server, ServerCredentials.createInsecure());
}
