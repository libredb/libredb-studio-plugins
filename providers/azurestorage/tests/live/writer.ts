/**
 * What the live check writes and counts with, straight at the server and not through the package: one request signed
 * with the development key by this file's own hand, so that a fault of the package's signer shows, and the two kinds
 * of SAS and the token the checks sign in with.
 */
import { createHmac } from "node:crypto";
import * as http from "node:http";
import * as https from "node:https";
import { ACCOUNT, KEY } from "../helpers/credentials";
import type { Server } from "./stack";

export type Service = "blob" | "queue" | "table";
const AFTER: Readonly<Record<Service, number>> = { blob: 0, queue: 1, table: 2 };
const VERSION = "2021-12-02";

export interface Call {
  readonly method?: string;
  /** As it is sent, without the account. */
  readonly path: string;
  readonly query?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string | Buffer;
  /** Another sign-in than the development key: another key, a SAS, or a token. */
  readonly key?: string;
  readonly sas?: string;
  readonly token?: string;
}

export interface Answered {
  readonly status: number;
  readonly headers: http.IncomingHttpHeaders;
  readonly bytes: Buffer;
}

export const escaped = (text: string): string =>
  encodeURIComponent(text).replace(/[!'()*]/g, (sign) => `%${sign.charCodeAt(0).toString(16).toUpperCase()}`);
export const query = (fields: Readonly<Record<string, string | number | undefined>>): string =>
  Object.entries(fields)
    .filter(([, value]) => value !== undefined)
    .map(([name, value]) => `${escaped(name)}=${escaped(String(value))}`)
    .join("&");

const mac = (text: string, key = KEY): string =>
  createHmac("sha256", Buffer.from(key, "base64")).update(text).digest("base64");

function textToSign(service: Service, method: string, path: string, asked: string, h: Record<string, string>): string {
  const resource = `/${ACCOUNT}${path}`;
  const of = (name: string): string => h[name] ?? "";
  if (service === "table") {
    return [method, "", of("content-type"), of("x-ms-date"), resource].join("\n");
  }
  const own = Object.keys(h).filter((name) => name.startsWith("x-ms-"));
  const pairs = asked === "" ? [] : asked.split("&").map((pair) => pair.split("=").map(decodeURIComponent));
  return [
    ...[method, "", "", of("content-length") === "0" ? "" : of("content-length"), "", of("content-type")],
    ...["", "", of("if-match"), "", "", ""],
    ...own.sort().map((name) => `${name}:${of(name)}`),
    resource +
      pairs
        .sort(([a], [b]) => (a! < b! ? -1 : 1))
        .map(([name, value]) => `\n${name}:${value}`)
        .join(""),
  ].join("\n");
}

/** One agent for each form, so thousands of writes do not each open a connection. */
const plain = new http.Agent({ keepAlive: true, maxSockets: 8 });
const secure = new https.Agent({ keepAlive: true, maxSockets: 8 });

export function send(server: Server, service: Service, call: Call): Promise<Answered> {
  const { method = "GET", path, query: asked = "", headers = {}, body, key = KEY, sas, token } = call;
  const full = `/${ACCOUNT}${path}`;
  const all: Record<string, string> = {
    "x-ms-date": new Date().toUTCString(),
    "x-ms-version": VERSION,
    ...(service === "table"
      ? { accept: "application/json;odata=minimalmetadata", dataserviceversion: "3.0", maxdataserviceversion: "3.0" }
      : {}),
    ...headers,
    ...(body === undefined ? {} : { "content-length": String(Buffer.byteLength(body)) }),
  };
  if (token !== undefined) all.authorization = `Bearer ${token}`;
  else if (sas === undefined) {
    all.authorization = `SharedKey ${ACCOUNT}:${mac(textToSign(service, method, full, asked, all), key)}`;
  }
  const sent = [asked, sas].filter((each) => each !== undefined && each !== "").join("&");
  return new Promise((resolve, reject) => {
    const request = (server.tls ? https : http).request(
      {
        host: "localhost",
        port: server.port + AFTER[service],
        method,
        path: sent === "" ? full : `${full}?${sent}`,
        headers: all,
        agent: server.tls ? secure : plain,
        ...(server.tls ? { ca: server.ca } : {}),
        timeout: 30_000,
      },
      (answer) => {
        const parts: Buffer[] = [];
        answer
          .on("data", (part: Buffer) => parts.push(part))
          .on("error", reject)
          .on("end", () =>
            resolve({ status: answer.statusCode ?? 0, headers: answer.headers, bytes: Buffer.concat(parts) }),
          );
      },
    );
    request.on("error", reject).on("timeout", () => request.destroy(new Error("no answer in 30 seconds")));
    request.end(body);
  });
}

/** `send` for a write that must succeed. */
export async function write(server: Server, service: Service, call: Call): Promise<Answered> {
  const answer = await send(server, service, call);
  if (answer.status < 200 || answer.status > 299) {
    throw new Error(`${call.method ?? "GET"} ${call.path} was answered ${answer.status}: ${answer.bytes.toString()}`);
  }
  return answer;
}

/** A time as a SAS writes one, `hours` from now. */
export const inHours = (hours: number): string =>
  `${new Date(Date.now() + hours * 3_600_000).toISOString().slice(0, 19)}Z`;

export interface SasOf {
  readonly ss?: string;
  readonly srt?: string;
  readonly sp?: string;
  readonly st?: string;
  readonly se?: string;
  readonly spr?: string;
}

/** A SAS of the account. */
export function accountSas({
  ss = "bqt",
  srt = "sco",
  sp = "rl",
  st,
  se = inHours(48),
  spr = "https,http",
}: SasOf = {}): string {
  const sig = mac([ACCOUNT, sp, ss, srt, st ?? "", se, "", spr, VERSION, "", ""].join("\n"));
  return query({ sv: VERSION, ss, srt, sp, st, se, spr, sig });
}

/** A SAS of one container, one queue or one table, or of a range of keys of a table. */
export function resourceSas(
  kind: "container" | "queue" | "table",
  name: string,
  sp: string,
  range: { readonly spk?: string; readonly srk?: string; readonly epk?: string; readonly erk?: string } = {},
): string {
  const se = inHours(48);
  const service = kind === "container" ? "blob" : kind;
  const head = [sp, "", se, `/${service}/${ACCOUNT}/${name}`, "", "", "", VERSION];
  const { spk, srk, epk, erk } = range;
  const tail = {
    container: ["c", "", "", "", "", "", "", ""],
    queue: [],
    table: [spk ?? "", srk ?? "", epk ?? "", erk ?? ""],
  }[kind];
  const sig = mac([...head, ...tail].join("\n"));
  const own = { container: { sr: "c" }, queue: {}, table: { tn: name, ...range } }[kind];
  return query({ sv: VERSION, ...own, sp, se, sig });
}

/** An access token nobody signed, which the emulator reads for its times, its audience and its issuer alone. */
export function accessToken(seconds = 3_600): string {
  const part = (value: object): string => Buffer.from(JSON.stringify(value)).toString("base64url");
  const now = Math.floor(Date.now() / 1_000);
  const tid = "00000000-0000-0000-0000-000000000001";
  const claims = {
    aud: "https://storage.azure.com",
    iss: `https://sts.windows.net/${tid}/`,
    iat: now - 60,
    nbf: now - 60,
    exp: now + seconds,
    tid,
    oid: tid,
  };
  return `${part({ alg: "none", typ: "JWT" })}.${part(claims)}.${part({ of: "live check" })}`;
}
