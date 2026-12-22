/**
 * The cautions only a user's Test Connection asks for, never an error: an active resource alarm, an account with no
 * virtual host, and classic or quorum queues this account could take messages from. Studio calls it through the
 * record's `testConnection.check`, on the session the test opened, after its open and before its health.
 *
 * The queue check runs only when the broker lists the rabbitmq_stream_management plugin, and is bounded three ways:
 * the Queues page of at most the first 6 virtual hosts, at most 50 tracking GETs, and one check deadline over all of
 * it. Measured on RabbitMQ 4.3.6 with 30,000 queues in one virtual host, one Queues page took up to 0.8 s, so 6 pages
 * take at most about 4.8 s, half the 10 s check deadline; 50 tracking GETs took under 35 ms in all. One caution covers
 * every virtual host, and says that its count is a floor when a bound or the deadline left a queue unchecked.
 *
 * Every GET of the check names its own signal, the check deadline joined with the call's signal, which aborts at Test
 * Connection's own deadline: the management client keeps a GET's own signal over the call's (`withCallBounds`), so
 * the check joins the call's itself, and either one stops the check the same way. Each caution is a sentence of
 * errors.ts, and none names a queue or a virtual host.
 */
import type { CheckCaution } from "@libredb/provider-sdk/calls";
import { ALARM_CAUTION, NO_VHOSTS_CAUTION, readableQueuesCaution, TimeoutError, VhostAccessError } from "./errors";
import {
  type DeadlineSignalFactory,
  RABBITMQ_TEST_CHECK_DEADLINE_MS,
  RABBITMQ_TEST_CHECK_MAX_QUEUES,
  RABBITMQ_TEST_CHECK_MAX_VHOSTS,
} from "./limits";
import type { GetOptions, ManagementClient } from "./management/client";
import type { TrackingProbe } from "./tracking-probe";

const QUEUE_TYPES: ReadonlySet<string> = new Set(["classic", "quorum"]);

/** A GET the check deadline, or its own deadline, stopped: the check ends there and counts what it did not reach. */
const stoppedByDeadline = (error: unknown) => error instanceof TimeoutError;

/** The check's cautions, in the order Studio shows them; `within` is the call's signal. */
export async function testConnectionCautions(
  client: ManagementClient,
  tracking: TrackingProbe,
  deadlineSignal: DeadlineSignalFactory,
  within: AbortSignal,
): Promise<CheckCaution[]> {
  const options: GetOptions = {
    within: AbortSignal.any([deadlineSignal(RABBITMQ_TEST_CHECK_DEADLINE_MS), within]),
    site: "test-connection",
  };
  const cautions: string[] = [];
  if ((await client.get("alarms", {}, options)).active) cautions.push(ALARM_CAUTION);
  const vhosts = await client.get("vhosts", {}, options);
  if (vhosts.length === 0) return [...cautions, NO_VHOSTS_CAUTION].map((text) => ({ text }));
  if (!(await tracking.streamManagementListed(options))) return cautions.map((text) => ({ text }));

  let readable = 0;
  let readableVhosts = 0;
  let budget = RABBITMQ_TEST_CHECK_MAX_QUEUES;
  // False once a queue or a virtual host goes unchecked, which makes the count a floor.
  let complete = vhosts.length <= RABBITMQ_TEST_CHECK_MAX_VHOSTS;
  let stopped = false;
  for (const { name: vhost } of vhosts.slice(0, RABBITMQ_TEST_CHECK_MAX_VHOSTS)) {
    if (stopped || budget === 0) {
      complete = false;
      break;
    }
    let queues: readonly string[];
    try {
      // oxlint-disable-next-line no-await-in-loop -- one page at a time, inside the check's bounds.
      const page = await client.get("queues-page", { vhost }, options);
      queues = page.items.filter((row) => QUEUE_TYPES.has(row.type)).map((row) => row.name);
      if (page.filteredCount > page.items.length) complete = false;
    } catch (error) {
      // A virtual host this account may not list holds nothing it could take.
      if (error instanceof VhostAccessError) continue;
      if (!stoppedByDeadline(error)) throw error;
      complete = false;
      break;
    }
    const before = readable;
    for (const queue of queues) {
      if (budget === 0) {
        complete = false;
        break;
      }
      budget -= 1;
      try {
        // oxlint-disable-next-line no-await-in-loop -- one tracking GET at a time, inside the check's bounds.
        const access = await tracking.queueReadableByAccount(vhost, queue, options);
        if (access === "readable") readable += 1;
        else if (access === "unchecked") complete = false;
      } catch (error) {
        if (!stoppedByDeadline(error)) throw error;
        stopped = true;
        complete = false;
        break;
      }
    }
    if (readable > before) readableVhosts += 1;
  }

  if (readable > 0) cautions.push(readableQueuesCaution(readable, readableVhosts, complete));
  return cautions.map((text) => ({ text }));
}
