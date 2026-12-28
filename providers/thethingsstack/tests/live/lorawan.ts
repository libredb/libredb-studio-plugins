/**
 * A simulated LoRaWAN device and its gateway, enough to make a real server hold what the package reads: a join, data
 * uplinks, the answer to a status request, and a gateway's status. The device speaks LoRaWAN 1.0.3 and the gateway
 * the Semtech UDP packet forwarder protocol, version 2.
 */
import { createCipheriv, randomBytes } from "node:crypto";
import { createSocket, type Socket } from "node:dgram";

const ecb = (key: Buffer, block: Buffer): Buffer => {
  const c = createCipheriv("aes-128-ecb", key, null).setAutoPadding(false);
  return Buffer.concat([c.update(block), c.final()]);
};
const xor = (a: Buffer, b: Buffer): Buffer => Buffer.from(a.map((v, i) => v ^ (b[i] ?? 0)));
/** The doubling of RFC 4493's subkeys: a shift by one bit, and its constant where a bit fell out. */
const double = (block: Buffer): Buffer => {
  const out = Buffer.from(block.map((byte, i) => ((byte << 1) | ((block[i + 1] ?? 0) >> 7)) & 0xff));
  if (((block[0] ?? 0) & 0x80) !== 0) out[15] = (out[15] ?? 0) ^ 0x87;
  return out;
};
/** AES-CMAC, RFC 4493. */
export function cmac(key: Buffer, message: Buffer): Buffer {
  const k1 = double(ecb(key, Buffer.alloc(16)));
  const k2 = double(k1);
  const blocks = Math.max(1, Math.ceil(message.length / 16));
  const last = message.subarray((blocks - 1) * 16);
  const tail =
    last.length === 16
      ? xor(last, k1)
      : xor(Buffer.concat([last, Buffer.from([0x80]), Buffer.alloc(15 - last.length)]), k2);
  let x: Buffer = Buffer.alloc(16);
  for (let i = 0; i < blocks - 1; i += 1) x = ecb(key, xor(x, message.subarray(i * 16, i * 16 + 16)));
  return ecb(key, xor(x, tail));
}
const reversed = (hex: string): Buffer => Buffer.from(hex, "hex").reverse();

/** What a device holds of its session. */
export interface DeviceSession {
  devAddr: string;
  nwkSKey: Buffer;
  appSKey: Buffer;
  fCnt: number;
}

export function joinRequest(appKey: string, joinEui: string, devEui: string, devNonce: number): Buffer {
  const nonce = Buffer.alloc(2);
  nonce.writeUInt16LE(devNonce);
  const body = Buffer.concat([Buffer.from([0x00]), reversed(joinEui), reversed(devEui), nonce]);
  return Buffer.concat([body, cmac(Buffer.from(appKey, "hex"), body).subarray(0, 4)]);
}
export function readJoinAccept(appKey: string, phy: Buffer, devNonce: number): DeviceSession {
  const key = Buffer.from(appKey, "hex");
  const plain = Buffer.concat(
    Array.from({ length: (phy.length - 1) / 16 }, (_, i) => ecb(key, phy.subarray(1 + i * 16, 17 + i * 16))),
  );
  const body = plain.subarray(0, -4);
  const mic = cmac(key, Buffer.concat([phy.subarray(0, 1), body])).subarray(0, 4);
  if (!mic.equals(plain.subarray(-4))) throw new Error("join-accept MIC differs");
  const nonce = Buffer.alloc(2);
  nonce.writeUInt16LE(devNonce);
  const derive = (tag: number) =>
    ecb(key, Buffer.concat([Buffer.from([tag]), body.subarray(0, 6), nonce, Buffer.alloc(7)]));
  return {
    devAddr: Buffer.from(body.subarray(6, 10)).reverse().toString("hex"),
    nwkSKey: derive(1),
    appSKey: derive(2),
    fCnt: 0,
  };
}
export function dataUp(
  session: DeviceSession,
  fPort: number | null,
  payload: Buffer,
  options: { fOpts?: Buffer; confirmed?: boolean } = {},
): Buffer {
  const fOpts = options.fOpts ?? Buffer.alloc(0);
  const addr = reversed(session.devAddr);
  const cnt = Buffer.alloc(4);
  cnt.writeUInt32LE(session.fCnt);
  const enc = Buffer.alloc(payload.length);
  for (let i = 0; i * 16 < payload.length; i += 1) {
    const a = Buffer.concat([Buffer.from([1, 0, 0, 0, 0, 0]), addr, cnt, Buffer.from([0, i + 1])]);
    const s = ecb(fPort === 0 ? session.nwkSKey : session.appSKey, a);
    for (let j = i * 16; j < Math.min(payload.length, i * 16 + 16); j += 1)
      enc[j] = (payload[j] ?? 0) ^ (s[j - i * 16] ?? 0);
  }
  const msg = Buffer.concat([
    Buffer.from([options.confirmed ? 0x80 : 0x40]),
    addr,
    Buffer.from([0x80 | fOpts.length]),
    cnt.subarray(0, 2),
    fOpts,
    ...(fPort === null ? [] : [Buffer.from([fPort]), enc]),
  ]);
  const b0 = Buffer.concat([Buffer.from([0x49, 0, 0, 0, 0, 0]), addr, cnt, Buffer.from([0, msg.length])]);
  session.fCnt += 1;
  return Buffer.concat([msg, cmac(session.nwkSKey, Buffer.concat([b0, msg])).subarray(0, 4)]);
}
/** The MAC commands in a downlink's header. */
export const downFOpts = (phy: Buffer): Buffer => phy.subarray(8, 8 + ((phy[5] ?? 0) & 0x0f));

/** One Semtech UDP packet forwarder. */
export class GatewaySimulator {
  private readonly socket: Socket = createSocket("udp4");
  private readonly downlinks: Buffer[] = [];
  private readonly eui: Buffer;
  private readonly port: number;
  constructor(eui: string, port: number) {
    this.eui = Buffer.from(eui, "hex");
    this.port = port;
    this.socket.on("message", (m) => {
      if (m[3] === 3) {
        const { txpk } = JSON.parse(m.subarray(4).toString()) as { txpk: { data: string } };
        this.downlinks.push(Buffer.from(txpk.data, "base64"));
        void this.send(5, m.subarray(1, 3), Buffer.from('{"txpk_ack":{"error":"NONE"}}'));
      }
    });
  }
  private send(kind: number, token: Buffer, body: Buffer): Promise<void> {
    return new Promise((resolve, reject) => {
      this.socket.send(
        Buffer.concat([Buffer.from([2]), token, Buffer.from([kind]), this.eui, body]),
        this.port,
        "127.0.0.1",
        (e) => (e ? reject(e) : resolve()),
      );
    });
  }
  pull(): Promise<void> {
    return this.send(2, randomBytes(2), Buffer.alloc(0));
  }
  /** Pulls until the process ends, so the server holds the gateway connected; neither timer nor socket holds a process. */
  stayConnected(): void {
    this.socket.unref();
    setInterval(() => void this.pull(), 2_000).unref();
  }
  uplink(phy: Buffer, datr = "SF7BW125", freq = 868.1): Promise<void> {
    const rxpk = [
      {
        tmst: Math.round(performance.now() * 1_000) >>> 0,
        chan: 0,
        rfch: 0,
        freq,
        stat: 1,
        modu: "LORA",
        datr,
        codr: "4/5",
        rssi: -42,
        lsnr: 9.5,
        size: phy.length,
        data: phy.toString("base64"),
      },
    ];
    return this.send(0, randomBytes(2), Buffer.from(JSON.stringify({ rxpk })));
  }
  status(): Promise<void> {
    const time = new Date()
      .toISOString()
      .replace("T", " ")
      .replace(/\.\d+Z$/, " GMT");
    return this.send(
      0,
      randomBytes(2),
      Buffer.from(
        JSON.stringify({
          stat: { time, lati: 52.37, long: 4.88, alti: 12, rxnb: 2, rxok: 2, rxfw: 2, ackr: 100, dwnb: 1, txnb: 1 },
        }),
      ),
    );
  }
  /** The next frame the server asked this gateway to send, or undefined where none came in time. */
  async downlink(waitMs: number): Promise<Buffer | undefined> {
    const end = Date.now() + waitMs;
    while (this.downlinks.length === 0 && Date.now() < end) await new Promise((r) => setTimeout(r, 25));
    return this.downlinks.shift();
  }
  close(): void {
    this.socket.close();
  }
}
