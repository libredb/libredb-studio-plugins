/**
 * The tree and the source, held to the legacy provider's own answers: `legacy-tree-answers.json` is what the legacy
 * RabbitMQ provider answered through Studio's legacy bridge at the parent of the move (a2b360bb6), over the recorded
 * management captures of 4.3.6 (a ledger generator ran it; each case keeps the request, the answer or the refusal's
 * kind and sentence, and the management GETs it sent). The implementation's tree and source run here over the same
 * captures, in the same order on one session per capture, so the listing memo the describe reads is the same.
 *
 * The implementation is called as the host calls it after its own checks; the host's checks of a request's shape are
 * the SDK's, held by its own tests. Test Connection's check is called through the served record, as Studio's host calls
 * it on the session a test opened.
 */
import { describe, expect, test } from "bun:test";
import { PROVIDER_ERROR_KEY } from "@libredb/provider-sdk/errors";
import { RABBITMQ_AGENT_STREAM_COLUMNS } from "../../src/agent-metadata-read";
import { SYSTEM_CLOCK } from "../../src/limits";
import { CONSUMERS_NOT_PUBLISHED } from "../../src/errors";
import { rabbitmqProviderImpl } from "../../src/provider";
import legacy from "../fixtures/legacy-tree-answers.json" with { type: "json" };
import { type CaptureSet, loadManagementCapture, stubAnswers } from "../helpers/captures";
import { createManagementStub, jsonOk } from "../helpers/management-stub";
import { AGENT_METADATA, callContext, openContext, served } from "../helpers/served";

interface Case {
  readonly capture: string;
  readonly request: Record<string, unknown>;
  readonly answer?: unknown;
  readonly refusal?: { readonly kind: string; readonly message: string };
  readonly gets: readonly string[];
}

/** The kind a thrown error carries, as the host reads it, and its sentence. */
function refusalOf(error: unknown): { kind: unknown; message: string } {
  const record = Object.getOwnPropertyDescriptor(error, PROVIDER_ERROR_KEY)?.value as { kind?: unknown } | undefined;
  return { kind: record?.kind, message: (error as Error).message };
}

/** A Queues folder's rows without the message counts, which the legacy provider read and dropped. */
function withoutQueueCounts(request: Record<string, unknown>, answer: unknown): unknown {
  if (request.action !== "list" || request.kind !== "queue") return answer;
  const listing = answer as { readonly objects: readonly { readonly rowCount?: number }[] };
  return { ...listing, objects: listing.objects.map(({ rowCount: _, ...object }) => object) };
}

/** A queue's or a stream's source without its part `id`: the Summary took the place of the legacy Counts part. */
function withoutPart(request: Record<string, unknown>, answer: unknown, id: "summary" | "counts"): unknown {
  const kind = (request.source as { readonly kind: string } | undefined)?.kind;
  if (kind !== "queue" && kind !== "stream") return answer;
  const document = answer as { readonly parts: readonly { readonly id: string }[] };
  return { ...document, parts: document.parts.filter((part) => part.id !== id) };
}

/** A legacy source whose Consumers part shows an empty list with no count, which the package says is not published. */
function withoutUncountedConsumers(answer: unknown): unknown {
  const document = answer as { readonly parts?: readonly { readonly id: string; readonly text?: string }[] };
  if (document.parts === undefined) return answer;
  const parts = document.parts.map((part) =>
    part.id === "consumers" && part.text === JSON.stringify({ count: null, consumers: [] }, null, 2)
      ? { id: part.id, label: "Consumers", unavailable: CONSUMERS_NOT_PUBLISHED }
      : part,
  );
  return { ...document, parts };
}

/** The stub key of the Queues folder's page of one virtual host. */
const QUEUES_PAGE = (vhost: string) =>
  `GET /api/queues/${encodeURIComponent(vhost)}?columns=name,type,state,messages,messages_ready,messages_unacknowledged&disable_stats=true&enable_queue_totals=true&page=1&page_size=500&sort=name`;

describe("the tree and the source", () => {
  test("every tree and source request answers as the legacy provider answered it, but for a queue's message count, the Summary and an uncounted consumer list", async () => {
    const cases = legacy.cases as unknown as readonly Case[];
    expect(cases.length).toBeGreaterThan(30);
    const byCapture = Map.groupBy(cases, (each) => each.capture);
    for (const [capture, group] of byCapture) {
      const stub = createManagementStub(stubAnswers(loadManagementCapture(legacy.captureSet as CaptureSet, capture)));
      // The generator's clock read 0, so the counts' sample time is the epoch on both sides.
      const impl = rabbitmqProviderImpl({
        managementTransport: stub.factory,
        clock: { ...SYSTEM_CLOCK, now: () => 0 },
      });
      // oxlint-disable-next-line no-await-in-loop -- one session per capture, its requests in the generator's order.
      const { handle } = await impl.open(openContext({ connection: { amqpPort: "" } }));
      for (const each of group) {
        const sent = stub.requests.length;
        let outcome: { answer?: unknown; refusal?: unknown };
        try {
          const answer =
            "source" in each.request
              ? // oxlint-disable-next-line no-await-in-loop -- the requests run in the generator's order.
                await impl.objects?.source?.(handle, each.request.source as never, callContext())
              : // oxlint-disable-next-line no-await-in-loop -- the requests run in the generator's order.
                await impl.objects?.tree?.(handle, each.request as never, callContext());
          const plain = withoutQueueCounts(each.request, JSON.parse(JSON.stringify(answer)));
          outcome = { answer: withoutPart(each.request, plain, "summary") };
        } catch (error) {
          outcome = { refusal: refusalOf(error) };
        }
        const gets = stub.requests.slice(sent).map((request) => `${request.path}?${request.query}`);
        expect({ capture, request: each.request, ...outcome, gets }).toEqual({
          capture,
          request: each.request,
          ...(each.refusal === undefined
            ? { answer: withoutUncountedConsumers(withoutPart(each.request, each.answer, "counts")) }
            : { refusal: each.refusal }),
          gets: [...each.gets],
        });
      }
      // oxlint-disable-next-line no-await-in-loop -- each capture's session closes before the next opens.
      await impl.close(handle, callContext());
    }
  });

  test("an agent-mode session describes a stream with the agent read's columns", async () => {
    const stub = createManagementStub(stubAnswers(loadManagementCapture("4.3.6", "session-studio-reader")));
    const impl = rabbitmqProviderImpl({ managementTransport: stub.factory });
    const { handle } = await impl.open(openContext({ connection: { amqpPort: "" }, policy: AGENT_METADATA }));
    const one = await impl.objects?.tree?.(
      handle,
      { action: "describe", path: ["/", "st-orders"], kind: "stream" },
      callContext(),
    );
    expect(one).toEqual({
      detail: { path: ["/", "st-orders"], columns: RABBITMQ_AGENT_STREAM_COLUMNS, indexes: [], foreignKeys: [] },
    });
    const many = (await impl.objects?.tree?.(
      handle,
      { action: "describeMany", container: ["/"], kind: "stream" },
      callContext(),
    )) as unknown as {
      details: { columns: unknown }[];
    };
    expect(many.details.length).toBeGreaterThan(0);
    for (const detail of many.details) expect(detail.columns).toEqual(RABBITMQ_AGENT_STREAM_COLUMNS);
    await impl.close(handle, callContext());
  });
});

test("a name past 255 bytes, as an MQTT client's queue has, is listed in its folder with every other", async () => {
  // Measured on 4.3.6: the queue of an MQTT client with a client id of 300 characters, and an exchange made over HTTP.
  const queue = `mqtt-subscription-${"c".repeat(300)}qos1`;
  const long = "e".repeat(300);
  const stub = createManagementStub(stubAnswers(loadManagementCapture("4.3.6", "session-studio-reader")));
  const impl = rabbitmqProviderImpl({ managementTransport: stub.factory });
  const { handle } = await impl.open(openContext({ connection: { amqpPort: "" } }));
  const answers = {
    vhosts: [{ name: "/" }, { name: long }],
    queues: [
      { name: queue, type: "classic", state: "running", messages: 1 },
      { name: "orders", type: "classic", state: "running", messages: 2 },
      { name: long, type: "stream", state: "running" },
    ],
    exchanges: [{ name: long, type: "topic", durable: true, auto_delete: false, internal: false }],
  };
  const page = (items: readonly unknown[]) => jsonOk({ filtered_count: items.length, items });
  stub.answer(
    "GET /api/queues/%2F?columns=name,type,state&disable_stats=true&page=1&page_size=500&sort=type&sort_reverse=true",
    page(answers.queues.toReversed()),
  );
  stub.answer(QUEUES_PAGE("/"), page(answers.queues));
  stub.answer(
    "GET /api/exchanges/%2F?columns=name,type,durable,auto_delete,internal&page=1&page_size=500&sort=name",
    page(answers.exchanges),
  );
  stub.answer("GET /api/vhosts", jsonOk(answers.vhosts));
  const names = async (kind: string) => {
    const listing = await impl.objects?.tree?.(handle, { action: "list", container: ["/"], kind }, callContext());
    return (listing as unknown as { objects: { path: string[] }[] }).objects.map((object) => object.path.at(-1));
  };
  expect(await names("queue")).toEqual([queue, "orders"]);
  expect(await names("stream")).toEqual([long]);
  expect(await names("exchange")).toEqual([long]);
  const containers = await impl.objects?.tree?.(handle, { action: "containers" }, callContext());
  expect(JSON.stringify(containers)).toContain(long);
  await impl.close(handle, callContext());
});

describe("Test Connection's check", () => {
  const QUEUES = QUEUES_PAGE;

  test("Test Connection's own checks: alarms, vhosts, extensions, the Queues pages and the tracking GETs", async () => {
    const stub = createManagementStub({
      "GET /api/whoami": jsonOk({ name: "studio-reader", tags: ["management"] }),
      "GET /api/overview?columns=rabbitmq_version,product_name": jsonOk({
        rabbitmq_version: "4.3.6",
        product_name: "RabbitMQ",
      }),
      "GET /api/health/checks/alarms": jsonOk({ status: "ok" }),
      "GET /api/vhosts": jsonOk([{ name: "/" }, { name: "billing" }]),
      "GET /api/extensions": jsonOk([{ javascript: ["stream.js"] }]),
      [QUEUES("/")]: jsonOk({
        filtered_count: 2,
        items: [
          { name: "st-orders", type: "stream", state: "running" },
          { name: "orders", type: "classic", state: "running" },
        ],
      }),
      [QUEUES("billing")]: jsonOk({ filtered_count: 1, items: [{ name: "ledger", type: "quorum", state: "running" }] }),
      "GET /api/stream/%2F/orders/tracking": { status: 401, body: "{}" },
      "GET /api/stream/billing/ledger/tracking": { status: 503, body: "{}" },
    });
    const record = served(rabbitmqProviderImpl({ managementTransport: stub.factory }) as never);
    const { handle } = await record.open(openContext({ connection: { amqpPort: "" } }));
    const since = stub.requests.length;
    const answer = await record.testConnection?.check?.(handle, callContext(15_000));
    expect(answer).toEqual({
      cautions: [
        {
          text: "This account can read 1 classic or quorum queue in 1 virtual host, so a client using it could take its messages. Studio consumes none, and peeks at them only where Broker operations allows it.",
        },
      ],
    });
    expect(stub.keys().slice(since)).toEqual([
      "GET /api/health/checks/alarms",
      "GET /api/vhosts",
      "GET /api/extensions",
      QUEUES("/"),
      "GET /api/stream/%2F/orders/tracking",
      QUEUES("billing"),
      "GET /api/stream/billing/ledger/tracking",
    ]);
    await record.close(handle, callContext());
  });

  test("an unexpected broker failure during the check rises as the boundary's error, which Studio answers as its own caution", async () => {
    const stub = createManagementStub({
      "GET /api/whoami": jsonOk({ name: "studio-reader", tags: ["management"] }),
      "GET /api/overview?columns=rabbitmq_version,product_name": jsonOk({
        rabbitmq_version: "4.3.6",
        product_name: "RabbitMQ",
      }),
      "GET /api/health/checks/alarms": { status: 500, body: "" },
    });
    const record = served(rabbitmqProviderImpl({ managementTransport: stub.factory }) as never);
    const { handle } = await record.open(openContext({ connection: { amqpPort: "" } }));
    let thrown: unknown;
    try {
      await record.testConnection?.check?.(handle, callContext(15_000));
    } catch (error) {
      thrown = error;
    }
    expect(refusalOf(thrown).kind).toBe("connection");
    expect(refusalOf(thrown).message).toContain("answered with a server error (500)");
    await record.close(handle, callContext());
  });
});
