/**
 * What the live check fills its servers with: an input, a second index set, streams, two readers and a token, and the
 * messages people have. 3,000 messages a second apart, 2,500 at one millisecond of which half stand in two index sets,
 * messages a table may trip over, large ones, and a field of some thousand values over twelve indices, whose numbers
 * are known to the last. The times count back from the moment it is called.
 */
import { ask, askStorage, type Servers } from "./stack";

export interface Message {
  readonly ms: number;
  readonly source: string;
  readonly text: string;
  readonly fields?: Readonly<Record<string, unknown>>;
}

export interface Seeded {
  /** The moment the messages count back from, and the millisecond 2,500 of them share. */
  readonly now: number;
  readonly crowded: number;
  readonly streams: Readonly<Record<"Shop" | "Bank" | "Private", string>>;
  readonly user: string;
  /** The password of both readers: the one that may read three streams, and the one that may read none. */
  readonly password: string;
  readonly lonely: string;
  readonly token: string;
  /** The day the first of the twelve indices begins with, and the messages of each value on each day. */
  readonly firstDay: number;
  readonly clients: Readonly<Record<string, readonly number[]>>;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const count = <T>(length: number, of: (at: number) => T): T[] => Array.from({ length }, (_, at) => of(at));
const DAY = 86_400_000;
const DAYS = 12;
const PER_DAY = 4_000;
const CLIENTS = 6_000;
/** A number no double holds, sent with its digits. */
const BIG = "9007199254740993";
const MAX_BATCH = 1_000;
const MAX_BATCH_LENGTH = 4_000_000;

/** Calls the API as the administrator, which has to be taken. */
async function call(servers: Servers, path: string, body?: unknown): Promise<Record<string, unknown>> {
  const response = await ask(servers, path, body);
  const text = await response.text();
  if (!response.ok) throw new Error(`${path} was answered ${response.status}: ${text.slice(0, 300)}`);
  return (text === "" ? {} : JSON.parse(text)) as Record<string, unknown>;
}

const written = ({ ms, source, text, fields = {} }: Message): string =>
  JSON.stringify({
    version: "1.1",
    host: source,
    short_message: text,
    timestamp: ms / 1_000,
    ...Object.fromEntries(Object.entries(fields).map(([name, value]) => [`_${name}`, value])),
  }).replace(JSON.stringify(BIG), BIG);

/** Sends messages in the form one input of Graylog takes. */
async function send(servers: Servers, messages: readonly Message[]): Promise<void> {
  let batch: string[] = [];
  let length = 0;
  const flush = async () => {
    for (let tries = 0; batch.length > 0; tries += 1) {
      // oxlint-disable-next-line no-await-in-loop -- sent again only where the input was not there yet.
      const response = await fetch(`http://127.0.0.1:${servers.gelf}/gelf`, {
        method: "POST",
        // The input keeps the last message of a batch until its connection ends.
        headers: { connection: "close" },
        body: batch.join("\n"),
      }).catch(() => undefined);
      if (response?.status === 202) break;
      if (tries === 60) throw new Error(`messages were answered ${response?.status}`);
      // oxlint-disable-next-line no-await-in-loop -- as above.
      await sleep(500);
    }
    batch = [];
    length = 0;
  };
  for (const message of messages) {
    const line = written(message);
    if (batch.length === MAX_BATCH || length + line.length > MAX_BATCH_LENGTH) {
      // oxlint-disable-next-line no-await-in-loop -- one batch at a time.
      await flush();
    }
    batch.push(line);
    length += line.length;
  }
  await flush();
}

/** Waits until as many documents as were sent can be read. */
async function settled(servers: Servers, expected: number): Promise<void> {
  let seen = 0;
  for (let tries = 0; tries < 240; tries += 1) {
    // oxlint-disable-next-line no-await-in-loop -- asked again only while some are missing.
    await askStorage(servers, "_refresh", "POST");
    // oxlint-disable-next-line no-await-in-loop -- as above.
    seen = ((await askStorage(servers, "graylog_*,bank_*/_count")) as { count: number }).count;
    if (seen >= expected) return;
    // oxlint-disable-next-line no-await-in-loop -- as above.
    await sleep(500);
  }
  throw new Error(`${seen} of ${expected} messages are stored`);
}

/** Waits until the list of a stream's fields has those of each kind of message: the server renews it some time after. */
async function listed(servers: Servers, stream: string): Promise<void> {
  let missing: string[] = [];
  for (let tries = 0; tries < 300; tries += 1) {
    // oxlint-disable-next-line no-await-in-loop -- asked again only while some are missing.
    const fields = (await call(servers, "views/fields", { streams: [stream] })) as unknown as { name: string }[];
    const names = new Set(fields.map(({ name }) => name));
    missing = ["big", "client", "code", "line", "part", "region"].filter((name) => !names.has(name));
    if (missing.length === 0) return;
    // oxlint-disable-next-line no-await-in-loop -- as above.
    await sleep(1_000);
  }
  throw new Error(`the list of fields lacks ${missing.join(", ")}`);
}

interface IndexSet {
  readonly id: string;
  readonly default?: boolean;
}

/** Begins a new index in the set the messages go to, so the next ones stand in another. */
async function rotate(servers: Servers): Promise<void> {
  const { index_sets: sets } = await call(servers, "system/indices/index_sets?skip=0&limit=0");
  const { id } = (sets as IndexSet[]).find((each) => each.default === true) as IndexSet;
  await call(servers, `system/deflector/${id}/cycle`, {});
  await sleep(3_000);
}

/** A repeatable sequence of numbers below 1. */
function sequence(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
    return state / 2_147_483_648;
  };
}

/** The messages of one day by client: what is frequent on one day is rare on another, as addresses of clients are. */
function clientsOf(day: number, firstDay: number, random: () => number): Message[] {
  const weights = count(CLIENTS, (at) => 1 / (at + 20));
  const sums: number[] = [];
  for (const weight of weights) sums.push((sums.at(-1) ?? 0) + weight);
  const all = sums.at(-1) as number;
  return count(PER_DAY, () => {
    const drawn = random() * all;
    const client = (sums.findIndex((sum) => sum > drawn) + day * 37) % CLIENTS;
    return {
      ms: firstDay + day * DAY + Math.floor(random() * DAY),
      source: "proxy",
      text: "request",
      fields: { client: `10.0.${Math.floor(client / 250)}.${client % 250}`, took_ms: client % 700 },
    };
  });
}

/** Messages a table may trip over. */
const ODD = [
  "an \u001b[31merror\u001b[0m in \u001b[1mred\u001b[0m",
  "Exception in thread main\n\tat com.example.Main(Main.java:5)\n\tat java.base",
  "bell \u0007 and tab\there",
  "\u{1f600} and \u202eabc",
  '{"time":"yesterday","level":"info"}',
  "x".repeat(200_000),
  "<script>alert(1)</script>",
  "=1+1",
];

const INPUT = {
  title: "live",
  type: "org.graylog2.inputs.gelf.http.GELFHttpInput",
  global: true,
  configuration: {
    bind_address: "0.0.0.0",
    port: 12201,
    recv_buffer_size: 1_048_576,
    enable_bulk_receiving: true,
    max_chunk_size: 16_777_216,
    enable_cors: false,
    idle_writer_timeout: 60,
    number_worker_threads: 2,
    tcp_keepalive: false,
    tls_enable: false,
    decompress_size_limit: 16_777_216,
  },
};

/** Makes the input, the second index set, the streams, the readers and the token. */
async function settle(servers: Servers, password: string) {
  await call(servers, "system/inputs", INPUT);
  const { index_sets: sets } = await call(servers, "system/indices/index_sets?skip=0&limit=0");
  const main = (sets as IndexSet[]).find((each) => each.default === true) as IndexSet;
  // A set is made from the server's own default, since each version asks for members of its own.
  const members = Object.entries(main).filter(
    ([name, value]) => !["id", "default", "can_be_default"].includes(name) && value !== null,
  );
  const bank = await call(servers, "system/indices/index_sets", {
    ...Object.fromEntries(members),
    title: "Bank",
    description: "a second index set",
    index_prefix: "bank",
    index_analyzer: "standard",
    creation_date: new Date().toISOString(),
  });
  const streamOf = async (title: string, source: string, set: unknown): Promise<string> => {
    const stream = {
      title,
      description: title,
      matching_type: "AND",
      remove_matches_from_default_stream: false,
      index_set_id: set,
      rules: [{ field: "source", type: 2, value: source, inverted: false, description: "" }],
    };
    // The newer version takes a stream beside those it is shared with.
    const first = await ask(servers, "streams", stream);
    const made = first.ok
      ? ((await first.json()) as Record<string, unknown>)
      : await call(servers, "streams", { entity: stream, share_request: null });
    await call(servers, `streams/${String(made.stream_id)}/resume`, {});
    return String(made.stream_id);
  };
  const streams = {
    Shop: await streamOf("Shop", "^(shop|twin|single)$", main.id),
    Bank: await streamOf("Bank", "^(bank|twin)$", bank.id),
    Private: await streamOf("Private", "^secret$", main.id),
  };
  const userOf = async (username: string): Promise<string> => {
    await call(servers, "users", {
      username,
      password,
      email: `${username}@example.org`,
      first_name: "Live",
      last_name: "Check",
      roles: ["Reader"],
      permissions: [],
      session_timeout_ms: 28_800_000,
    });
    return String((await call(servers, `users/${username}`)).id);
  };
  const reader = await userOf("reader");
  await userOf("lonely");
  const { token } = await call(servers, `users/${reader}/tokens/live`, { token_ttl: "P30D" });
  for (const stream of [streams.Shop, streams.Bank, "000000000000000000000001"]) {
    // oxlint-disable-next-line no-await-in-loop -- one share at a time.
    await call(servers, `authz/shares/entities/grn::::stream:${stream}`, {
      selected_grantee_capabilities: { [`grn::::user:${reader}`]: "view" },
    });
  }
  // The server routes messages by its streams some seconds after they were made.
  await sleep(5_000);
  return { streams, token: String(token) };
}

export async function seed(servers: Servers): Promise<Seeded> {
  // Signs a header, JSON and an address each write in a form of their own.
  const password = 'pa ss:w&rd<1>"q\\uote';
  const { streams, token } = await settle(servers, password);
  const now = Math.floor(Date.now() / 1_000) * 1_000;
  const back = (seconds: number): number => now - seconds * 1_000;
  const crowded = back(7_200) + 123;
  const firstDay = (Math.floor(now / DAY) - 20) * DAY;
  const random = sequence(5);
  const clients: Record<string, number[]> = {};
  let documents = 0;
  for (let day = 0; day < DAYS; day += 1) {
    const messages = clientsOf(day, firstDay, random);
    for (const { fields } of messages) {
      const days = (clients[String(fields?.client)] ??= Array<number>(DAYS).fill(0));
      days[day] = (days[day] as number) + 1;
    }
    /* oxlint-disable no-await-in-loop -- each day has an index of its own, so it is stored before the next one. */
    await send(servers, messages);
    documents += messages.length;
    await settled(servers, documents);
    await rotate(servers);
    /* oxlint-enable no-await-in-loop */
  }
  const messages: Message[] = [
    ...count(3_000, (at) => ({
      ms: back(3_000 - at),
      source: "shop",
      text: `order ${at}`,
      fields: {
        severity: at % 50 === 0 ? "error" : "info",
        took_ms: at % 700,
        path: `/api/${at % 7}`,
        ...(at % 2 === 0 ? { region: `r${at % 3}` } : {}),
      },
    })),
    ...count(2_500, (at) => ({ ms: crowded, source: at % 2 === 0 ? "twin" : "single", text: `burst ${at}` })),
    ...[-2, -1, 1, 2].map((step) => ({ ms: crowded + step, source: "single", text: `edge ${step}` })),
    ...ODD.map((text, at) => ({
      ms: back(5_000) + at,
      source: "odd",
      text,
      fields: { line: `own ${at}`, time: "noon", big: BIG, zip: "007", part: 1.5 },
    })),
    ...count(600, (at) => ({
      ms: back(20_000 - at),
      source: "large",
      text: `${at} ${"x".repeat(at < 30 ? 200_000 : 15_000)}`,
    })),
    ...count(40, (at) => ({ ms: back(400 - at), source: "bank", text: `invoice ${at}`, fields: { code: at } })),
    { ms: back(300), source: "secret", text: "private" },
  ];
  await send(servers, messages);
  // A twin stands in both index sets, and so does what the bank sent, which is in the stream of every message too.
  await settled(servers, documents + messages.length + 1_250 + 40);
  await listed(servers, streams.Shop);
  return { now, crowded, streams, user: "reader", password, lonely: "lonely", token, firstDay, clients };
}
