/**
 * A server of this process that answers bytes as a test writes them, for answers no encoder of the protocol makes: a
 * group, a tag of five bytes, millions of empty messages.
 */
import { Server, ServerCredentials, type ServerWritableStream, type sendUnaryData } from "@grpc/grpc-js";
import { adoptServer } from "./fake-server";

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
export function held(field: number, bytes: Uint8Array | string | readonly number[]): Buffer {
  const inner = Buffer.from(bytes as string);
  return Buffer.concat([varint(field * 8 + 2), varint(inner.length), inner]);
}

/** The capabilities of a server of version 4.1.5: field 1 of them is the version. */
const CAPABILITIES = held(1, held(1, "surrealdb-4.1.5"));

/** One value, 1, as the read that proves a sign-in is answered. */
const PROOF = [
  held(1, [0x10, 1]),
  held(2, Buffer.concat([Buffer.from([0x18, 1]), held(7, held(1, [0x20, 1]))])),
  held(3, [0x08, 1]),
];

/**
 * Answers the first Query, which proves the sign-in, and each other one with `messages`; one of them may be made when
 * it is sent, so that not all are held.
 */
export async function startRawServer(
  messages: readonly (Buffer | (() => Buffer))[],
  capabilities = CAPABILITIES,
): Promise<number> {
  const same = (bytes: Buffer): Buffer => bytes;
  const method = (name: string, responseStream: boolean) => ({
    path: `/surrealdb.protocol.rpc.v1.SurrealDBService/${name}`,
    requestStream: false,
    responseStream,
    requestSerialize: same,
    requestDeserialize: same,
    responseSerialize: same,
    responseDeserialize: same,
  });
  let proved = false;
  const server = new Server({ "grpc.max_send_message_length": -1 });
  server.addService({ GetCapabilities: method("GetCapabilities", false), Query: method("Query", true) }, {
    GetCapabilities: (_call: unknown, answer: sendUnaryData<Buffer>) => answer(null, capabilities),
    Query: (call: ServerWritableStream<Buffer, Buffer>) => {
      call.on("error", () => undefined);
      const answer = proved ? messages : PROOF;
      proved = true;
      for (const message of answer) call.write(typeof message === "function" ? message() : message);
      call.end();
    },
  } as never);
  return adoptServer(server, ServerCredentials.createInsecure());
}
