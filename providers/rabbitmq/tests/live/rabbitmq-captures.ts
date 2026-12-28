/**
 * Records what a pinned broker answers the package, as the files under `tests/fixtures/<version>/` that
 * `tests/integration/rabbitmq-provider.test.ts` replays: the package's own record, driven through two recording seams,
 * the management transport and the AMQP dial.
 *
 *   docker run -d --memory 1g --ulimit nofile=65536:65536 -p 127.0.0.1:5672:5672 -p 127.0.0.1:15672:15672 \
 *     -v "$PWD/providers/rabbitmq/tests/fixtures/docker/enabled_plugins:/etc/rabbitmq/enabled_plugins:ro" \
 *     -v "$PWD/providers/rabbitmq/tests/fixtures/docker/loopback.conf:/etc/rabbitmq/conf.d/20-loopback.conf:ro" \
 *     -e RABBITMQ_DEFAULT_USER=libredb-admin -e RABBITMQ_DEFAULT_PASS="$RABBITMQ_LIVE_ADMIN_PASSWORD" \
 *     "<image>@$RABBITMQ_LIVE_DIGEST"
 *   bun providers/rabbitmq/tests/live/rabbitmq-seed.ts && bun providers/rabbitmq/tests/live/rabbitmq-captures.ts
 *
 * with the environment `tests/helpers/rabbitmq-live.ts` reads. `loopback.conf` makes `studio-browse` a user
 * the broker admits from its own host alone, for the capture of that refusal. The version is the pinned digest's. A
 * version that has captures is refused: they are frozen evidence, so a retake starts by deleting them.
 */
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { ProviderImpl } from "@libredb/provider-sdk/calls";
import { createTextTransport } from "@libredb/provider-sdk/net";
import type { ServedHandle } from "@libredb/provider-sdk/testing";
import { type AmqpDial, type AmqpSocket, dialAmqp } from "../../src/amqp/dial";
import type { ManagementTransportFactory } from "../../src/management/client";
import { rabbitmqProviderImpl } from "../../src/provider";
import { type ManagementExchange, splitFrames } from "../helpers/captures";
import { requestKey } from "../helpers/management-stub";
import { AdminApi, liveTarget, RABBITMQ_PINNED_DIGESTS, segment } from "../helpers/rabbitmq-live";
import { answered, callContext, openContext, served } from "../helpers/served";
import { seedHash } from "./rabbitmq-seed";

const target = liveTarget();
const version = RABBITMQ_PINNED_DIGESTS[target.digest] as string;
const root = path.join(import.meta.dir, "../fixtures", version);
if (existsSync(path.join(root, "amqp")))
  throw new Error(`${root} holds the captures of ${version}: delete them to take them again.`);

/** The reads the replay runs, by the name of their file. */
const READS: Readonly<Record<string, string>> = {
  "read-st-orders-first-7": '{"vhost": "/", "stream": "st-orders", "from": "first", "limit": 7}',
  "read-st-orders-offset-9-limit-4": '{"vhost": "/", "stream": "st-orders", "from": {"offset": 9}, "limit": 4}',
  "read-st-events-last": '{"vhost": "/", "stream": "st-events", "from": "last", "limit": 50}',
  "read-st-routes": '{"vhost": "/", "stream": "st-routes", "from": "first", "limit": 50}',
  "read-st-amqp10": '{"vhost": "/", "stream": "st-amqp10", "from": "first", "limit": 50}',
  "read-st-spoof": '{"vhost": "/", "stream": "st-spoof", "from": "first", "limit": 50}',
  "read-st-uuid-key": '{"vhost": "/", "stream": "st-uuid-key", "from": "first", "limit": 50}',
  "read-st-hostile-headers": '{"vhost": "/", "stream": "st-hostile-headers", "from": "first", "limit": 50}',
  "read-st-buffer-shape": '{"vhost": "/", "stream": "st-buffer-shape", "from": "first", "limit": 50}',
  "read-st-g2-poison-mid-first": '{"vhost": "/", "stream": "st-g2-poison-mid", "from": "first", "limit": 50}',
  "read-st-g2-poison-mid-offset-2-limit-1":
    '{"vhost": "/", "stream": "st-g2-poison-mid", "from": {"offset": 2}, "limit": 1}',
  "read-g9-poison-first": '{"vhost": "/", "stream": "g9-poison", "from": "first", "limit": 50}',
  "read-h1-props-offset-1-limit-1": '{"vhost": "/", "stream": "h1-props", "from": {"offset": 1}, "limit": 1}',
  "read-h3-solo-offset-2-limit-1": '{"vhost": "/", "stream": "h3-solo", "from": {"offset": 2}, "limit": 1}',
  "read-h3-wide-first": '{"vhost": "/", "stream": "h3-wide", "from": "first", "limit": 50}',
};

/** What one connection carried from the broker, and how much of it had come when the client closed the connection. */
interface AmqpRecording {
  readonly server: Uint8Array[];
  closedAt: number | null;
}

/** Keeps each answer once per key and status, as the stub that replays it answers one per key. */
function recordingTransport(sink: ManagementExchange[], typeCheckAsStream: boolean): ManagementTransportFactory {
  return (options) => {
    const transport = createTextTransport(options);
    return {
      async request(request) {
        const url = new URL(request.url);
        if (typeCheckAsStream && url.searchParams.get("columns") === "type,online,members")
          return {
            status: 200,
            contentType: "application/json",
            retryAfter: null,
            text: '{"type":"stream","online":["n"],"members":["n"]}',
          };
        const response = await transport.request(request);
        const key = requestKey({ method: "GET", url: request.url });
        if (!sink.some((exchange) => exchange.key === key && exchange.status === response.status)) {
          const mark = key.indexOf("?");
          sink.push({
            method: "GET",
            key,
            path: url.pathname,
            query: mark === -1 ? "" : key.slice(mark + 1),
            status: response.status,
            contentType: response.contentType,
            body: response.text,
          });
        }
        return response;
      },
      close: () => transport.close(),
    };
  };
}

const closesConnection = (data: Uint8Array): boolean =>
  splitFrames(data).some((frame) => frame.channel === 0 && frame.classId === 10 && frame.methodId === 50);

function recordingDial(sink: AmqpRecording[]): AmqpDial {
  return async (endpoint, signal) => {
    const socket = await dialAmqp(endpoint, signal);
    const recording: AmqpRecording = { server: [], closedAt: null };
    sink.push(recording);
    let received = 0;
    const recorded = {
      write(data: Uint8Array) {
        if (recording.closedAt === null && closesConnection(data)) recording.closedAt = received;
        return socket.write(data);
      },
      on(event: "data", listener: (chunk: Uint8Array) => void) {
        if (event !== "data") return socket.on(event as never, listener as never);
        return socket.on("data", (chunk) => {
          recording.server.push(chunk.slice());
          received += chunk.length;
          listener(chunk);
        });
      },
      pause: () => socket.pause(),
      resume: () => socket.resume(),
      destroy: () => socket.destroy(),
      get destroyed() {
        return socket.destroyed;
      },
    };
    return recorded as AmqpSocket;
  };
}

/**
 * The bytes a replay needs: each whole frame that came before the client closed the connection, then the connection's
 * own frames alone. A delivery in flight after that close is one the package discards, and would only grow the file.
 */
function repliedBytes({ server, closedAt }: AmqpRecording): Uint8Array {
  const bytes = new Uint8Array(Buffer.concat(server));
  if (closedAt === null) return bytes;
  return new Uint8Array(
    Buffer.concat(
      splitFrames(bytes)
        .filter((frame) => frame.end <= closedAt || (frame.type === 1 && frame.channel === 0))
        .map((frame) => bytes.subarray(frame.start, frame.end)),
    ),
  );
}

function write(kind: "management" | "amqp", name: string, surface: string, body: Record<string, unknown>): void {
  const $captured = {
    image: `rabbitmq:${version}-management@${target.digest}`,
    digest: target.digest,
    version,
    seed: seedHash(),
    date: new Date().toISOString(),
    surface,
  };
  const text = `${JSON.stringify({ $captured, ...body }, null, 1)}\n`;
  for (const secret of [target.adminPassword, target.fixturePassword])
    for (const form of [secret, Buffer.from(secret).toString("base64")])
      if (text.includes(form)) throw new Error(`${kind}/${name} would carry a password; it is not written.`);
  mkdirSync(path.join(root, kind), { recursive: true });
  writeFileSync(path.join(root, kind, `${name}.json`), text);
}

const said = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** One session of the served record as `user`, with every answer and every byte it got. */
async function recorded(
  user: string,
  run: (session: {
    readonly tree: (request: Record<string, unknown>) => Promise<unknown>;
    readonly source: (path: readonly string[], kind: string) => Promise<unknown>;
    readonly read: (name: string, statement: string, surface?: string) => Promise<void>;
  }) => Promise<void> = async () => {},
  options: { readonly password?: string; readonly typeCheckAsStream?: boolean } = {},
): Promise<ManagementExchange[]> {
  const exchanges: ManagementExchange[] = [];
  const connections: AmqpRecording[] = [];
  const provider = served(
    rabbitmqProviderImpl({
      managementTransport: recordingTransport(exchanges, options.typeCheckAsStream === true),
      dial: recordingDial(connections),
    }) as ProviderImpl<unknown>,
  ) as ProviderImpl<ServedHandle>;
  const connection = {
    host: target.host,
    port: target.managementPort,
    amqpPort: String(target.amqpPort),
    user,
    password: options.password ?? target.fixturePassword,
  };
  let handle: ServedHandle;
  try {
    ({ handle } = await provider.open(openContext({ connection })));
  } catch (error) {
    console.log(`${user}: ${said(error)}`);
    return exchanges;
  }
  await run({
    tree: async (request) => provider.objects?.tree?.(handle, request as never, callContext()),
    source: async (at, kind) => {
      try {
        await provider.objects?.source?.(handle, { path: at, kind }, callContext());
      } catch (error) {
        console.log(`${user} ${at.join(" ")}: ${said(error)}`);
      }
    },
    read: async (name, statement, surface = statement) => {
      const before = connections.length;
      let outcome: string;
      try {
        const request = { statement, page: { unlimited: true } } as const;
        const answer = await answered(await provider.console.execute(handle, request, callContext()));
        outcome = `${answer.rowCount} rows; ${(answer.warnings ?? []).map(({ message }) => message).join(" | ")}`;
      } catch (error) {
        outcome = said(error);
      }
      console.log(`${name}: ${outcome}`);
      const recording = connections[before];
      if (recording === undefined) return;
      const serverBytes = Buffer.from(repliedBytes(recording)).toString("base64");
      write("amqp", name, surface, { request: statement, serverBytes });
    },
  });
  await provider.close(handle, callContext());
  return exchanges;
}

/** An open the broker must refuse with 401: any other answer is a broker set up differently, and is not written. */
async function refusedOpen(user: string, password?: string): Promise<{ readonly exchanges: ManagementExchange[] }> {
  const exchanges = await recorded(user, undefined, password === undefined ? {} : { password });
  if (!exchanges.some(({ path: at, status }) => at === "/api/whoami" && status === 401))
    throw new Error(`The broker did not refuse ${user} with 401.`);
  return { exchanges };
}

const session = await recorded("studio-reader", async ({ tree, source, read }) => {
  await tree({ action: "containers" });
  for (const vhost of ["/", "billing"]) {
    // oxlint-disable-next-line no-await-in-loop -- one request at a time, in the order the files hold them
    await tree({ action: "count", container: [vhost] });
    for (const kind of ["stream", "queue", "exchange"])
      // oxlint-disable-next-line no-await-in-loop -- one request at a time, in the order the files hold them
      await tree({ action: "list", container: [vhost], kind });
  }
  await source(["/", ""], "exchange");
  // oxlint-disable-next-line no-await-in-loop -- one request at a time, in the order the files hold them
  for (const [name, statement] of Object.entries(READS)) await read(name, statement);
});
write("management", "session-studio-reader", "the tree, the default exchange and the reads' type checks", {
  exchanges: session,
});

write(
  "management",
  "error-401-not-authorized",
  "an open as studio-reader with a wrong password",
  await refusedOpen("studio-reader", `${target.fixturePassword}-not`),
);
write(
  "management",
  "error-401-not-management-user",
  "an open as studio-untagged, a user without a tag",
  await refusedOpen("studio-untagged"),
);
write(
  "management",
  "error-401-localhost-only",
  "an open from outside the broker's host as a loopback user",
  await refusedOpen("studio-browse"),
);

write("management", "error-404", "the counts of a missing virtual host, a missing queue and a missing stream", {
  exchanges: await recorded("studio-reader", async ({ tree, source, read }) => {
    await tree({ action: "count", container: ["evidence-missing"] });
    await source(["/", "q-missing"], "queue");
    await read("missing-stream", '{"vhost": "/", "stream": "st-missing", "from": "first", "limit": 1}');
  }),
});
write("management", "error-403-consume", "an open and the type check of st-restricted as studio-reader", {
  exchanges: await recorded("studio-reader", ({ read }) =>
    read(
      "error-403-consume",
      '{"vhost": "/", "stream": "st-restricted", "from": "first", "limit": 1}',
      "st-restricted as studio-reader",
    ),
  ),
});

// A virtual host of this step's own, which studio-reader has no permissions on: the open passes and AMQP refuses it.
const admin = new AdminApi(target);
await admin.call("PUT", "/api/vhosts/evidence-refused", {});
try {
  await admin.call("PUT", `/api/permissions/evidence-refused/${segment(target.adminUser)}`, {
    configure: ".*",
    write: ".*",
    read: ".*",
  });
  await recorded(
    "studio-reader",
    async ({ read }) => {
      for (const [name, vhost, surface] of [
        ["error-530-access-refused", "evidence-refused", "a virtual host studio-reader has no permissions on"],
        ["error-530-vhost-not-found", "evidence-missing", "a virtual host that does not exist"],
      ] as const)
        // oxlint-disable-next-line no-await-in-loop -- one request at a time, in the order the files hold them
        await read(
          name,
          JSON.stringify({ vhost, stream: "s", from: "first", limit: 1 }),
          `${surface}; type check answered as a stream`,
        );
    },
    { typeCheckAsStream: true },
  );
} finally {
  await admin.call("DELETE", "/api/vhosts/evidence-refused", undefined, [204, 404]);
}
