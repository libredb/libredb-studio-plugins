/**
 * What the live check fills its servers with: two tenants with the lines people have (JSON taken apart, a stack trace,
 * colours, bytes that are no text), 1,200 lines at one nanosecond and a stream field with 12,000 values. More tenants
 * hold very long lines, more lines at one nanosecond than a request asks for, several streams over the edge of an hour,
 * and lines on both sides of the edge of a range. The times count back from the moment it is called, for the package
 * reads the last hour and the last day.
 */
import { ask, type Servers, tenantHeaders } from "./stack";

interface Line {
  readonly ns: bigint;
  readonly msg: string;
  readonly fields: Readonly<Record<string, string>>;
}

const SECOND = BigInt(1_000_000_000);
const NO_TEXT = Uint8Array.from([0xff, 0xfe]);
/** The fields that make a stream, where a line has them. */
const STREAM = "app,env,part,pod";
/** What one request sends at most. */
const MAX_SENT = 8_000_000;

export interface Seeded {
  /** The moment the lines count back from, and the nanosecond 1,200 of them share. */
  readonly now: string;
  readonly crowded: string;
  /** The edge of an hour, with 2,000 lines of several streams on each side. */
  readonly hour: string;
}

/** A time as the server reads it, with all of its nine digits. */
const timeOf = (ns: bigint): string =>
  `${new Date(Number(ns / BigInt(1_000_000))).toISOString().slice(0, 19)}.${String(ns % SECOND).padStart(9, "0")}Z`;

const textOf = ({ ns, msg, fields }: Line): string =>
  `${JSON.stringify({ _time: timeOf(ns), _msg: msg, ...fields })}\n`;

async function push(port: number, tenant: string, body: string | Uint8Array<ArrayBuffer>): Promise<void> {
  const response = await fetch(`http://127.0.0.1:${port}/insert/jsonline?_stream_fields=${STREAM}`, {
    method: "POST",
    headers: { ...tenantHeaders(tenant), "content-type": "application/stream+json" },
    body,
    signal: AbortSignal.timeout(60_000),
  });
  if (!response.ok) throw new Error(`a push was answered ${response.status}: ${(await response.text()).slice(0, 300)}`);
}

async function send(port: number, tenant: string, lines: readonly Line[]): Promise<void> {
  let body = "";
  for (const line of lines) {
    body += textOf(line);
    if (body.length < MAX_SENT) continue;
    // oxlint-disable-next-line no-await-in-loop -- one push at a time, for the server holds each in its memory.
    await push(port, tenant, body);
    body = "";
  }
  if (body !== "") await push(port, tenant, body);
}

/** Waits until a tenant shows as many lines as it was sent: a line can be read about a second after it was sent. */
async function shown(port: number, tenant: string, lines: number, hours = 24): Promise<void> {
  for (let tries = 0; tries < 150; tries += 1) {
    // oxlint-disable-next-line no-await-in-loop -- asked again only while lines are missing.
    const answer = await ask(port, `_time:${hours}h * | count() lines`, tenant);
    if (answer.trim() === JSON.stringify({ lines: String(lines) })) return;
    // oxlint-disable-next-line no-await-in-loop -- as above.
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error(`the tenant ${tenant} does not show its ${lines} lines`);
}

const count = <T>(length: number, of: (at: number) => T): T[] => Array.from({ length }, (_, at) => of(at));

/** Lines a table may trip over. */
const ODD = [
  " ",
  "\u001b[31merror\u001b[0m in \u001b[1mred\u001b[0m",
  "Exception in thread main\n\tat com.example.Main(Main.java:5)\n\tat java.base",
  "nul \u0000 and bell \u0007",
  "tab\there",
  "\u{1f600} and \u202eabc",
  '{"broken":',
  "x".repeat(200_000),
  "<script>alert(1)</script>",
  "=1+1",
];

/** Which stream a line is of, in the three sets of lines over the edge of an hour. */
const HOURS: Readonly<Record<string, (at: number) => number>> = {
  turns: (at) => at % 4,
  few: (at) => (at % 10 === 0 ? 0 : 1),
  blocks: (at) => Math.floor(at / 150) % 3,
};

export async function seed({ main, tight, cluster }: Servers): Promise<Seeded> {
  const now = BigInt(Math.floor(Date.now() / 1_000)) * SECOND;
  const crowded = now - BigInt(100) * SECOND + BigInt(123_456_789);
  const back = (seconds: number): bigint => now - BigInt(seconds) * SECOND;
  const shop = count(3_000, (at): Line => ({
    ns: back(3_000 - at),
    msg: `order ${at}`,
    fields: {
      app: "shop",
      env: "prod",
      level: at % 50 === 0 ? "error" : "info",
      ms: String(at % 700),
      path: `/api/${at % 7}`,
      trace_id: `t${at.toString(16).padStart(8, "0")}`,
    },
  }));
  await send(main, "7", [
    ...shop,
    ...count(600, (at): Line => ({
      ns: back(600 - at),
      msg: `invoice ${at} paid by card`,
      fields: { app: "billing", env: "prod", amount: "12.50" },
    })),
    ...[0, 1, 2].flatMap((part) =>
      count(400, (at): Line => ({
        ns: crowded,
        msg: `burst ${part} ${at}`,
        fields: { app: "burst", env: "prod", part: String(part) },
      })),
    ),
    ...count(20, (at): Line => {
      const step = at < 10 ? at - 10 : at - 9;
      return {
        ns: crowded + BigInt(step) * BigInt(1_000_000),
        msg: `edge ${step}`,
        fields: { app: "burst", env: "prod", part: "edge" },
      };
    }),
    ...ODD.map((msg, at): Line => ({ ns: back(60) + BigInt(at), msg, fields: { app: "odd", env: "test" } })),
    ...count(3, (): Line => ({ ns: back(50), msg: "same", fields: { app: "twins", env: "test" } })),
    {
      ns: back(40),
      msg: "inner",
      fields: {
        app: "clash",
        env: "test",
        time: "yesterday",
        line: "another",
        __proto: "p",
        constructor: "c",
        id: "9007199254740993",
      },
    },
    { ns: back(30), msg: "a value with signs", fields: { app: 'quo"ted\\ \u015f\n2', env: "test" } },
    { ns: back(9_000), msg: "backup done", fields: { app: "nightly", env: "prod" } },
  ]);
  const before = Buffer.from(`{"_time":"${timeOf(back(20))}","app":"bytes","env":"test","_msg":"raw `);
  await push(main, "7", Uint8Array.from(Buffer.concat([before, NO_TEXT, Buffer.from(' bytes"}\n')])));
  await send(main, "7:2", [
    { ns: back(5), msg: "bank line one", fields: { app: "ledger", env: "prod" } },
    { ns: back(4), msg: "bank line two", fields: { app: "ledger", env: "prod" } },
  ]);
  await send(
    main,
    "8",
    count(12_000, (at): Line => ({
      ns: back(10),
      msg: "hello",
      fields: { app: "wide", pod: `pod-${String(at).padStart(6, "0")}` },
    })),
  );
  // 501 lines of 200 KB, and 150 short lines in front of 600 of 15 KB.
  await send(
    main,
    "9",
    count(501, (at): Line => ({
      ns: back(2_000 - at),
      msg: `${at} ${"x".repeat(200_000)}`,
      fields: { app: "large" },
    })),
  );
  await send(
    main,
    "9",
    count(750, (at): Line => ({
      ns: back(1_000 - at),
      msg: at < 600 ? `${at} ${"x".repeat(15_000)}` : `${at} short`,
      fields: { app: "jump" },
    })),
  );
  const perHour = BigInt(3_600) * SECOND;
  const hour = ((now - BigInt(1_300) * SECOND) / perHour) * perHour;
  await send(
    main,
    "10",
    Object.entries(HOURS).flatMap(([app, streamOf]) =>
      count(4_000, (at): Line => ({
        ns: hour + BigInt(at - 2_000) * BigInt(600_000_000),
        msg: `line ${at}`,
        fields: { app, part: String(streamOf(at)) },
      })),
    ),
  );
  await send(main, "11", [
    ...count(20, (at): Line => ({ ns: back(120 - at), msg: `line ${at}`, fields: { app: "edges" } })),
    ...count(6, (at): Line => ({ ns: back(100), msg: `line ${20 + at}`, fields: { app: "edges" } })),
    ...count(300, (at): Line => ({ ns: back(100) - BigInt(1), msg: `before ${at}`, fields: { app: "before" } })),
    ...count(40, (at): Line => ({ ns: back(100), msg: `line ${at}`, fields: { app: "before" } })),
  ]);
  await send(main, "12", [
    ...count(5, (at): Line => ({ ns: back(200 - at), msg: `older ${at}`, fields: { app: "crowd" } })),
    ...count(10_500, (at): Line => ({ ns: back(100), msg: `at once ${at}`, fields: { app: "crowd" } })),
  ]);
  const few = count(1_800, (at): Line => ({
    ns: back(300 - Math.floor(at / 6)),
    msg: `line ${at}`,
    fields: { app: "a", part: String(at % 6) },
  }));
  await send(tight, "0", few);
  await send(cluster, "0", few);
  const tenants = { "7": 4_837, "7:2": 2, "8": 12_000, "9": 1_251, "10": 12_000, "11": 366, "12": 10_505 };
  for (const [tenant, lines] of Object.entries(tenants)) {
    // oxlint-disable-next-line no-await-in-loop -- one tenant after the other.
    await shown(main, tenant, lines);
  }
  await shown(tight, "0", few.length, 1);
  await shown(cluster, "0", few.length);
  return { now: String(now), crowded: String(crowded), hour: String(hour) };
}
