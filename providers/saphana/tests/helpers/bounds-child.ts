/**
 * What tests/unit/codec-bounds.test.ts runs in a process of its own, under a memory limit: answers that state far more
 * than they hold, and a large one that comes in small pieces. It prints what each came to.
 */
import { createServer } from "node:net";
import { MESSAGE } from "../../src/codec";
import { HanaError } from "../../src/errors";
import { cellReader } from "../../src/values";
import { ByteReader, decodeAnswer } from "../../src/codec";
import { readColumns } from "../../src/result";
import { collectPacket, MESSAGE_MAX_BYTES, Transport } from "../../src/transport";
import { endpointAt, LOOPBACK_EGRESS } from "./endpoint";
import { columnsPart, ints, packetOf, rowsPart, short, TYPE } from "./wire";

const ended = async (work: () => unknown): Promise<string> => {
  try {
    return String(await work());
  } catch (error) {
    return error instanceof HanaError ? `${error.kind} ${error.name}` : `${error}`;
  }
};

/** What a request comes to at a server that answers `chunks`, each on its own. */
async function answered(chunks: readonly Buffer[]): Promise<string> {
  const server = createServer((socket) => {
    socket.on("error", () => {});
    socket.once("data", () => {
      socket.write(Buffer.alloc(8));
      socket.once("data", () => {
        const send = (at: number): void => {
          const chunk = chunks[at];
          if (chunk !== undefined) socket.write(chunk, () => send(at + 1));
        };
        send(0);
      });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  const signal = AbortSignal.timeout(8_000);
  const outcome = await ended(async () => {
    const transport = await Transport.open(endpointAt(port), port, LOOPBACK_EGRESS, signal);
    try {
      const { parts } = await transport.send({ type: MESSAGE.fetch, parts: [] }, signal);
      return `read ${parts[0]?.body.length}`;
    } finally {
      transport.close();
    }
  });
  server.close();
  return outcome;
}

function headerOf(length: number): Buffer {
  const header = Buffer.alloc(32);
  header.writeUInt32LE(length, 12);
  header.writeInt16LE(1, 20);
  return header;
}

const large = MESSAGE_MAX_BYTES - 72;
const inPieces = (bytes: Buffer, size: number): Buffer[] =>
  Array.from({ length: Math.ceil(bytes.length / size) }, (_, index) =>
    bytes.subarray(index * size, (index + 1) * size),
  );

/** What an answer of `size` bytes comes to where each of them is a chunk of its own. */
function inSingleBytes(size: number): string {
  const packet = Buffer.concat([headerOf(size - 32), Buffer.alloc(size - 32, 7)]);
  const collect = collectPacket(size, () => new Error("too large"));
  for (let at = 0; at < size; at++) {
    const answer = collect(packet.subarray(at, at + 1));
    if (answer !== undefined) return `${at + 1 === size && answer.equals(packet) ? "read" : "cut at"} ${at + 1}`;
  }
  return "not read";
}

const countStated = packetOf({ parts: [{ kind: 5, count: 1, body: Buffer.alloc(64) }] });
countStated.writeInt16LE(-1, 58);
countStated.writeInt32LE(0x7fffffff, 60);

const column = [{ name: "A", type: TYPE.nvarchar }];
const longCell = Buffer.concat([Buffer.of(247), ints(0x7fffffff), Buffer.alloc(16)]);

const cases: Readonly<Record<string, () => Promise<string>>> = {
  "4 GiB stated": () => answered([headerOf(0xffffffff), Buffer.alloc(1_024)]),
  "one byte past the bound": () => answered([headerOf(MESSAGE_MAX_BYTES - 31)]),
  "32 MiB in pieces of 1 KiB": () =>
    answered(inPieces(packetOf({ parts: [{ kind: 5, count: 1, body: Buffer.alloc(large - 16) }] }), 1_024)),
  "12 MiB in pieces of one byte": () => ended(() => inSingleBytes(12 * 1024 * 1024)),
  "a scale of 32,767": () =>
    ended(() => cellReader({ name: "A", code: TYPE.fixed8, length: 1, scale: 32_767 }, String)),
  "a scale of 39": () => ended(() => cellReader({ name: "A", code: TYPE.fixed8, length: 1, scale: 39 }, String)),
  "a scale below 0": () => ended(() => cellReader({ name: "A", code: TYPE.fixed8, length: 1, scale: -1 }, String)),
  "2^31 arguments": () => ended(() => decodeAnswer(countStated)),
  "32,767 columns": () => ended(() => readColumns({ ...columnsPart(column), attributes: 0, count: 32_767 })),
  "a value of 2 GiB": () =>
    ended(() => cellReader({ name: "A", code: TYPE.nvarchar, length: 1, scale: 0 }, String)(new ByteReader(longCell))),
  "a length below 0": () =>
    ended(() =>
      cellReader(
        { name: "A", code: TYPE.nvarchar, length: 1, scale: 0 },
        String,
      )(new ByteReader(Buffer.concat([Buffer.of(246), short(-1), rowsPart(column, []).body]))),
    ),
};

const outcomes: Record<string, string> = {};
// oxlint-disable-next-line no-await-in-loop -- one case after another, so each has the memory to itself.
for (const [name, run] of Object.entries(cases)) outcomes[name] = await run();
console.log(JSON.stringify(outcomes));
