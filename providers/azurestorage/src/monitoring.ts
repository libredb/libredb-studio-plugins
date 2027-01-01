/**
 * What the account states of itself: which of its services answer this sign-in, health, and the overview. The sign-in
 * is tried with the smallest list of each service, or with the one resource the connection is for.
 */
import type { DatabaseOverview, HealthInfo, OverviewMetric } from "@libredb/provider-sdk/calls";
import type { Answer } from "./answer";
import { askBlobs } from "./blobs";
import type { Send } from "./client";
import { askEntities } from "./entities";
import { AzureError, isRefusal } from "./errors";
import { askNames, isOfOneService, type Kind, KINDS, NAMES_PER_REQUEST } from "./objects";
import type { Resource } from "./requests";

const AZURITE = /^Azurite-(?:Blob|Queue|Table)\/(\d{1,3}\.\d{1,3}\.\d{1,3})$/;

/** What the services said when they were tried. */
export interface Reached {
  /** The server by the name it gives itself. */
  readonly server: string;
  /** How long the first answer took. */
  readonly roundTripMs: number;
  /** The kinds whose service did not answer with a list. */
  readonly missing: readonly Kind[];
}

const serverOf = ({ headers }: Answer): string => {
  const [, version] = AZURITE.exec(headers.get("server") ?? "") ?? [];
  return version === undefined ? "Azure Storage" : `Azurite ${version}`;
};

/**
 * Asks for the first of what a kind has, or of the one resource. The answer is read as that list and not by its status
 * alone: on a wrong port another of the services answers the same address, with a list of its own.
 */
function askFirst(send: Send, kind: Kind, only?: Resource): Promise<unknown> {
  if (only === undefined) return askNames(send, kind, 1);
  const { name } = only;
  if (kind === "container") return askBlobs(send, { container: name, count: 1 });
  return kind === "table" ? askEntities(send, { table: name, count: 1 }) : send({ row: "queue", queue: name });
}

/**
 * The failure that says most where no service answered: that the sign-in is wrong, then any other refusal, and only
 * then that nobody is there, since an emulator may run without queues and tables.
 */
function telling(failures: readonly AzureError[]): AzureError {
  const [first] = failures;
  return (failures.find(({ code }) => code === "AuthenticationFailed") ?? failures.find(isRefusal) ?? first)!;
}

/** Tries the sign-in, where one service that answers is enough. */
export async function reach(send: Send, only?: Resource): Promise<Reached> {
  const started = performance.now();
  const asked = only === undefined ? KINDS : [only.kind];
  const answers: Pick<Reached, "server" | "roundTripMs">[] = [];
  const failures = new Map<Kind, AzureError>();
  await Promise.all(
    asked.map(async (kind) => {
      let server = "";
      const noting: Send = async (request) => {
        const answer = await send(request);
        server = serverOf(answer);
        return answer;
      };
      try {
        await askFirst(noting, kind, only);
        answers.push({ server, roundTripMs: Math.round(performance.now() - started) });
      } catch (error) {
        if (!isOfOneService(error)) throw error;
        failures.set(kind, error);
      }
    }),
  );
  // They stand in the order they came.
  const [first] = answers;
  if (first === undefined) throw telling(KINDS.flatMap((kind) => failures.get(kind) ?? []));
  return { ...first, missing: [...failures.keys()] };
}

export async function readHealth(send: Send, only?: Resource): Promise<HealthInfo> {
  const { server, roundTripMs } = await reach(send, only);
  return {
    databaseSize: "N/A",
    cacheHitRatio: "N/A",
    slowQueries: [],
    activeSessions: [],
    description: server,
    roundTripMs,
  };
}

const LABELS: Readonly<Record<Kind, string>> = { container: "Containers", table: "Tables", queue: "Queues" };
const counted = (count: number): string => count.toLocaleString("en-US");

/** What one reading says, undefined for a service that does not tell it. */
async function told<Told>(reading: Promise<Told>): Promise<Told | AzureError> {
  try {
    return await reading;
  } catch (error) {
    if (isOfOneService(error)) return error;
    throw error;
  }
}

export async function readOverview(send: Send, server: string, only?: Resource): Promise<DatabaseOverview> {
  const common = { version: server, uptime: "N/A", maxConnections: 0, databaseSize: "N/A", indexCount: 0 };
  if (only !== undefined) {
    return {
      ...common,
      tableCount: only.kind === "table" ? 1 : 0,
      tableCountSampledFrom: "the one resource this connection is for",
      metrics: [],
    };
  }
  const [account, ...lists] = await Promise.all([
    told(send({ row: "accountInformation" })),
    ...KINDS.map((kind) => told(askNames(send, kind, NAMES_PER_REQUEST[kind]))),
  ]);
  const failures = lists.filter((list) => list instanceof AzureError);
  if (failures.length === lists.length) throw telling(failures);
  const metrics: OverviewMetric[] = [];
  const metric = (id: string, label: string, value: number | string | undefined) => {
    if (value !== undefined) metrics.push({ id, label, value });
  };
  let tables: Pick<DatabaseOverview, "tableCount" | "tableCountSampledFrom"> = {
    tableCount: 0,
    tableCountSampledFrom: "not told to this sign-in",
  };
  for (const [at, list] of lists.entries()) {
    if (list instanceof AzureError) continue;
    const kind = KINDS[at]!;
    const { length } = list.items;
    const isWhole = list.next === undefined;
    metric(`${kind}s`, LABELS[kind], isWhole ? length : `${counted(length)} or more`);
    if (kind === "table") {
      tables = {
        tableCount: length,
        ...(isWhole ? {} : { tableCountSampledFrom: `the first ${counted(length)} of them` }),
      };
    }
  }
  if (!(account instanceof AzureError)) {
    metric("kind", "Kind of account", account.headers.get("x-ms-account-kind"));
    metric("sku", "Replication", account.headers.get("x-ms-sku-name"));
    metric(
      "hierarchical",
      "Folders are directories",
      account.headers.get("x-ms-is-hns-enabled") === "true" ? "yes" : undefined,
    );
  }
  return { ...common, ...tables, metrics };
}
