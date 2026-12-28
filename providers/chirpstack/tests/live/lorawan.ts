/**
 * What the live check sends over the air: LoRaWAN 1.0.3 uplinks and join requests, built from the specification, and a
 * gateway that speaks Semtech's UDP packet forwarder protocol to the gateway bridge.
 */
import { createCipheriv } from "node:crypto";
import dgram from "node:dgram";

function encryptBlock(key: Buffer, block: Buffer): Buffer {
  const cipher = createCipheriv("aes-128-ecb", key, null);
  cipher.setAutoPadding(false);
  return Buffer.concat([cipher.update(block), cipher.final()]);
}

const xor = (a: Buffer, b: Buffer) => Buffer.from(a.map((byte, index) => byte ^ (b[index] as number)));

/** RFC 4493's subkey step: a shift left by one bit, folded back by the constant. */
function doubled(block: Buffer): Buffer {
  const shifted = Buffer.from(block.map((byte, index) => ((byte << 1) | ((block[index + 1] ?? 0) >> 7)) & 0xff));
  if ((block[0] as number) >> 7) shifted[15] = (shifted[15] as number) ^ 0x87;
  return shifted;
}

/** AES-CMAC (RFC 4493). */
export function cmac(key: Buffer, message: Buffer): Buffer {
  const whole = doubled(encryptBlock(key, Buffer.alloc(16)));
  const last = Math.max(0, Math.ceil(message.length / 16) - 1) * 16;
  let state: Buffer = Buffer.alloc(16);
  for (let at = 0; at < last; at += 16) state = encryptBlock(key, xor(state, message.subarray(at, at + 16)));
  const rest = message.subarray(last);
  const padded = Buffer.concat([rest, Buffer.from([0x80]), Buffer.alloc(15)]).subarray(0, 16);
  return encryptBlock(key, xor(state, rest.length === 16 ? xor(rest, whole) : xor(padded, doubled(whole))));
}

const reversed = (hex: string) => Buffer.from(hex, "hex").reverse();
const uint32 = (value: number) => {
  const bytes = Buffer.alloc(4);
  bytes.writeUInt32LE(value);
  return bytes;
};

export interface Activation {
  readonly devAddr: string;
  readonly nwkSKey: string;
  readonly appSKey: string;
}

/** An unconfirmed uplink, its payload under the application key and its MIC under the network key. */
export function uplink(
  frame: Activation & { readonly fCnt: number; readonly fPort: number; readonly data: Buffer; readonly fOpts?: Buffer },
): Buffer {
  const address = reversed(frame.devAddr);
  const count = uint32(frame.fCnt);
  const fOpts = frame.fOpts ?? Buffer.alloc(0);
  const block = (first: number, last: number) =>
    Buffer.concat([Buffer.from([first, 0, 0, 0, 0, 0]), address, count, Buffer.from([0, last])]);
  const appKey = Buffer.from(frame.appSKey, "hex");
  const payload = Buffer.from(
    frame.data.map((byte, index) => byte ^ (encryptBlock(appKey, block(1, (index >> 4) + 1))[index % 16] as number)),
  );
  const message = Buffer.concat([
    Buffer.from([0x40]),
    address,
    Buffer.from([fOpts.length]),
    count.subarray(0, 2),
    fOpts,
    Buffer.from([frame.fPort]),
    payload,
  ]);
  const mic = cmac(Buffer.from(frame.nwkSKey, "hex"), Buffer.concat([block(0x49, message.length), message]));
  return Buffer.concat([message, mic.subarray(0, 4)]);
}

export function joinRequest(join: {
  readonly joinEui: string;
  readonly devEui: string;
  readonly devNonce: number;
  readonly appKey: string;
}): Buffer {
  const nonce = uint32(join.devNonce).subarray(0, 2);
  const message = Buffer.concat([Buffer.from([0]), reversed(join.joinEui), reversed(join.devEui), nonce]);
  return Buffer.concat([message, cmac(Buffer.from(join.appKey, "hex"), message).subarray(0, 4)]);
}

const PUSH_DATA = 0;
const PULL_DATA = 2;
const PULL_RESP = 3;
const TX_ACK = 5;

/** One gateway's packet forwarder, which acknowledges every downlink the bridge hands it. */
export function packetForwarder(port: number, gatewayId: string) {
  const socket = dgram.createSocket("udp4");
  const identity = Buffer.from(gatewayId, "hex");
  let token = 0;
  let clock = 1_000_000;
  const send = (bytes: Buffer) =>
    new Promise<void>((resolve, reject) => {
      socket.send(bytes, port, "127.0.0.1", (error) => (error ? reject(error) : resolve()));
    });
  const packet = (type: number, body: object | undefined) => {
    token++;
    const text = body === undefined ? "" : JSON.stringify(body);
    return send(Buffer.concat([Buffer.from([2, token >> 8, token & 0xff, type]), identity, Buffer.from(text)]));
  };
  const failures: unknown[] = [];
  socket.on("message", (message) => {
    if (message[3] !== PULL_RESP) return;
    const head = Buffer.from([2, message[1] as number, message[2] as number, TX_ACK]);
    send(Buffer.concat([head, identity, Buffer.from('{"txpk_ack":{"error":"NONE"}}')])).catch((error) =>
      failures.push(error),
    );
  });
  return {
    /** Opens the way for downlinks. */
    pull: () => packet(PULL_DATA, undefined),
    stat() {
      const time = `${new Date().toISOString().replace("T", " ").slice(0, 19)} GMT`;
      const counts = { rxnb: 1, rxok: 1, rxfw: 1, ackr: 100, dwnb: 0, txnb: 0 };
      return packet(PUSH_DATA, { stat: { time, lati: 53.5, long: 9.9, alti: 12, ...counts } });
    },
    push(frame: Buffer, radio: { readonly freq?: number; readonly rssi?: number; readonly lsnr?: number } = {}) {
      clock += 2_000_000;
      const received = { tmst: clock, chan: 0, rfch: 0, freq: 868.1, stat: 1, modu: "LORA", datr: "SF7BW125" };
      const signal = { codr: "4/5", rssi: -42, lsnr: 7.5, ...radio };
      const data = { size: frame.length, data: frame.toString("base64") };
      return packet(PUSH_DATA, { rxpk: [{ ...received, ...signal, ...data }] });
    },
    close() {
      socket.close();
      if (failures.length > 0) throw new AggregateError(failures, "a downlink could not be acknowledged");
    },
  };
}
