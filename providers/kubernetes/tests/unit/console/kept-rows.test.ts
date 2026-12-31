/**
 * What a statement keeps of the objects it lists: the fields it shows and nothing else, so objects of any size pass
 * under the 32 MiB that the rows of one list may hold together. Each list here has 40 objects with a note of 1 MiB in
 * every place a statement does not show.
 */
import { describe, expect, test } from "bun:test";
import { runKubectl } from "../../../src/console/run";
import { listKubernetesObjects } from "../../../src/objects";
import { fakeCluster, testSurface } from "../../helpers/cluster";
import { consoleContext, listAnswer, routes, tableAnswer, textAnswer } from "../../helpers/console";
import { jsonAnswer, type KubernetesAnswerFn } from "../../helpers/transport";

const note = "x".repeat(1024 * 1024);
const names = Array.from({ length: 40 }, (_unused, index) => `n${index}`);

const metadata = (name: string) => ({
  name,
  namespace: "shop",
  uid: note,
  labels: { app: "web" },
  annotations: { note },
});
const table = tableAnswer(
  [{ name: "Name" }],
  names.map((name) => ({ cells: [name], object: { kind: "PartialObjectMetadata", metadata: metadata(name) } })),
);
const events = listAnswer(
  names.map((name) => ({
    metadata: metadata(name),
    note,
    type: "Normal",
    reason: "Pulled",
    message: `pulled for ${name}`,
    lastTimestamp: "2026-10-10T11:55:00Z",
    involvedObject: { kind: "Pod", name },
    source: { component: "kubelet" },
  })),
);
const NODE_METRICS = "GET /apis/metrics.k8s.io/v1beta1/nodes?limit=500";

const LISTS: readonly { readonly statement: string; readonly rows: number; readonly answer: KubernetesAnswerFn }[] = [
  {
    statement: "get pods --show-labels",
    rows: 40,
    answer: routes({ "GET /api/v1/namespaces/shop/pods?limit=500&includeObject=Metadata": table }),
  },
  {
    statement: "get pods -w --show-labels",
    rows: 40,
    answer: routes({
      "GET /api/v1/namespaces/shop/pods?limit=500&includeObject=Metadata": table,
      "GET /api/v1/namespaces/shop/pods?watch=1&allowWatchBookmarks=true&resourceVersion=100&timeoutSeconds=10&includeObject=Metadata":
        textAnswer(""),
    }),
  },
  {
    statement: "events",
    rows: 40,
    answer: routes({ "GET /api/v1/namespaces/shop/events?limit=500": events }),
  },
  {
    statement: "describe pod web",
    rows: 45,
    answer: routes({
      "GET /api/v1/namespaces/shop/pods/web?includeObject=None": tableAnswer([{ name: "Name" }], [{ cells: ["web"] }]),
      "GET /api/v1/namespaces/shop/pods/web": jsonAnswer({ kind: "Pod", metadata: { name: "web", namespace: "shop" } }),
      "GET /api/v1/namespaces/shop/events?limit=500&fieldSelector=involvedObject.kind%3DPod%2CinvolvedObject.name%3Dweb%2CinvolvedObject.namespace%3Dshop":
        events,
    }),
  },
  {
    // Each document is over the 1 MiB a cell shows, so its row says so.
    statement: "get pods -o json",
    rows: 40,
    answer: routes({
      "GET /api/v1/namespaces/shop/pods?limit=500": listAnswer(names.map((name) => ({ metadata: metadata(name) }))),
    }),
  },
  {
    statement: "top node",
    rows: 40,
    answer: routes({
      [NODE_METRICS]: listAnswer(names.map((name) => ({ metadata: { name }, usage: { cpu: "1", memory: "1Gi" } }))),
      "GET /api/v1/nodes?limit=500": listAnswer(
        names.map((name) => ({
          metadata: metadata(name),
          spec: { note },
          status: { allocatable: { cpu: "2", memory: "4Gi", note }, images: [{ names: [note] }] },
        })),
      ),
    }),
  },
  {
    statement: "logs deploy/web",
    rows: 1,
    answer: routes({
      "GET /apis/apps/v1/namespaces/shop/deployments/web": {
        ...listAnswer([]),
        text: JSON.stringify({ metadata: { name: "web" }, spec: { selector: { matchLabels: { app: "web" } } } }),
      },
      "GET /api/v1/namespaces/shop/pods?limit=500&labelSelector=app%3Dweb": listAnswer(
        names.map((name) => ({
          metadata: metadata(name),
          spec: { nodeName: "n1", note, containers: [{ name: "app", image: note }] },
          status: { phase: "Running", note, containerStatuses: [{ restartCount: 0, image: note }] },
        })),
      ),
      "GET /api/v1/namespaces/shop/pods/n0/log?container=app&tailLines=500&limitBytes=1048576&timestamps=true":
        textAnswer("2026-10-10T11:00:00Z started\n"),
    }),
  },
];

describe("a list of large objects is read for the fields its statement shows", () => {
  test.each(LISTS)("$statement", async ({ statement, rows, answer }) => {
    const { context } = consoleContext(answer);
    const grid = await runKubectl(context, statement);
    expect(grid.rows).toHaveLength(rows);
    expect(JSON.stringify(grid).length).toBeLessThan(10_000);
  });

  test("the tree's folder", async () => {
    const { surface } = testSurface((request, line) =>
      line.startsWith("GET /api/v1/namespaces/shop/pods") ? table : fakeCluster()(request, line),
    );
    expect(await listKubernetesObjects(surface, ["shop"], "pods")).toHaveLength(40);
  });
});
