/**
 * What the live check fills its servers with: two tenants with the lines people have (JSON, logfmt, a stack trace,
 * colours, bytes that are no text), structured metadata, 1,200 lines at one nanosecond and a label with 12,000 values.
 * The times count back from the moment it is called, for the package reads the last hour and the last day.
 */
import { ask, type Servers } from "./stack";

type Line = readonly [ns: string, line: string, metadata?: Readonly<Record<string, string>>];
interface Stream {
  readonly stream: Readonly<Record<string, string>>;
  readonly values: readonly Line[];
}

const SECOND = 1_000_000_000n;
const HOUR = 3_600n * SECOND;
const NO_TEXT = Uint8Array.from([0xff, 0xfe]);

export interface Seeded {
  /** The moment the lines count back from, and the nanosecond 1,200 of them share. */
  readonly now: string;
  readonly crowded: string;
}

async function push(port: number, tenant: string | undefined, body: string | Uint8Array<ArrayBuffer>): Promise<void> {
  const response = await ask(port, "push", tenant, body);
  if (!response.ok) throw new Error(`a push was answered ${response.status}: ${(await response.text()).slice(0, 300)}`);
}
const send = (port: number, tenant: string | undefined, streams: readonly Stream[]) =>
  push(port, tenant, JSON.stringify({ streams }));

const count = <T>(length: number, of: (at: number) => T): T[] => Array.from({ length }, (_, at) => of(at));

/** Lines a table may trip over. */
const ODD = [
  "",
  " ",
  "\u001b[31merror\u001b[0m in \u001b[1mred\u001b[0m",
  "Exception in thread main\n\tat com.example.Main(Main.java:5)\n\tat java.base",
  "nul \u0000 and bell \u0007",
  "tab\there",
  "\u{1f600} and \u202eabc",
  '{"time":"yesterday","line":"inner","app":"inner app","__proto__":"p","constructor":"c","id":9007199254740993,"level":"info"}',
  '{"broken":',
  "x".repeat(200_000),
  "<script>alert(1)</script>",
  "=1+1",
];

export async function seed({ main, tight }: Servers): Promise<Seeded> {
  const now = BigInt(Math.floor(Date.now() / 1_000)) * SECOND;
  const crowded = now - 100n * SECOND + 123_456_789n;
  const back = (seconds: number): string => String(now - BigInt(seconds) * SECOND);
  await send(main, "shop", [
    {
      stream: { app: "shop", env: "prod", namespace: "store" },
      values: count(3_000, (at) => [
        back(3_000 - at),
        JSON.stringify({
          level: at % 50 === 0 ? "error" : "info",
          ms: at % 700,
          path: `/api/${at % 7}`,
          msg: `order ${at}`,
        }),
        { trace_id: `t${at.toString(16).padStart(8, "0")}`, user: `u${at % 11}` },
      ]),
    },
    {
      stream: { app: "billing", env: "prod", namespace: "store" },
      values: count(600, (at) => [
        back(600 - at),
        `level=${at % 9 === 0 ? "warn" : "info"} invoice=${at} amount=12.50 msg="paid by card"`,
      ]),
    },
    ...count(3, (part) => ({
      stream: { app: "burst", env: "prod", part: String(part) },
      values: count(400, (at): Line => [String(crowded), `burst ${part} ${at}`]),
    })),
    {
      stream: { app: "burst", env: "prod", part: "edge" },
      values: count(20, (at): Line => {
        const step = at < 10 ? at - 10 : at - 9;
        return [String(crowded + BigInt(step) * 1_000_000n), `edge ${step}`];
      }),
    },
    {
      stream: { app: "odd", env: "test" },
      values: ODD.map((line, at): Line => [String(now - 60n * SECOND + BigInt(at)), line]),
    },
    {
      stream: { app: "twins", env: "test" },
      values: [
        [back(50), "same"],
        [back(50), "same", { k: "1" }],
        [back(50), "same", { k: "2" }],
      ],
    },
    {
      stream: { app: "clash", env: "test" },
      values: [[back(40), '{"env":"parsed","user":"parsed"}', { user: "meta", line: "meta line", time: "meta time" }]],
    },
    { stream: { app: 'quo"ted\\ \u015f\n2', env: "test" }, values: [[back(30), "a value with signs"]] },
    { stream: { app: "nightly", env: "prod" }, values: [[String(now - 20n * HOUR), "backup done"]] },
    { stream: { app: "weekly", env: "prod" }, values: [[String(now - 120n * HOUR), "report done"]] },
  ]);
  const before = Buffer.from(`{"streams":[{"stream":{"app":"bytes","env":"test"},"values":[["${back(20)}","raw `);
  await push(main, "shop", Uint8Array.from(Buffer.concat([before, NO_TEXT, Buffer.from(' bytes"]]}]}')])));
  await send(main, "bank", [
    {
      stream: { app: "ledger", env: "prod" },
      values: [
        [back(5), "bank line one"],
        [back(4), "bank line two"],
      ],
    },
  ]);
  for (const part of [0, 1, 2]) {
    // oxlint-disable-next-line no-await-in-loop -- one push at a time, for the server takes no more at once.
    await send(
      main,
      "wide",
      count(4_000, (at) => ({
        stream: { app: "wide", pod: `pod-${String(part * 4_000 + at).padStart(6, "0")}` },
        values: [[back(10), "hello"]],
      })),
    );
  }
  await send(main, "large", [{ stream: { app: "large" }, values: [[back(7_200), "short"]] }]);
  for (const part of [0, 1, 2]) {
    // oxlint-disable-next-line no-await-in-loop -- as above, and ten lines of this size are what one push may hold.
    await send(main, "large", [
      {
        stream: { app: "large" },
        values: count(10, (at): Line => [back(100 - part * 10 - at), `${part * 10 + at} ${"x".repeat(200_000)}`]),
      },
    ]);
  }
  await send(
    tight,
    undefined,
    count(6, (n) => ({
      stream: { app: "a", n: String(n) },
      values: count(300, (at): Line => [back(300 - at), `line ${at}`]),
    })),
  );
  return { now: String(now), crowded: String(crowded) };
}
