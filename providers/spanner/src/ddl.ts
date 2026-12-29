/**
 * A change of the schema: started once, under an operation id of the package's own, and asked after until it is over.
 * Where the answer of the start was lost, the id tells whether the server took it, so it is never started again.
 */
import { randomBytes } from "node:crypto";
import { asSentence, SpannerError, wasUnsent } from "./errors";
import { type LaneAnswer, type LaneInput, NEVER } from "./lane";
import { CODE, isDefinite, placedIn } from "./refusals";
import { rowsSource } from "@libredb/provider-sdk/calls";
import type { Operation } from "./rpc";
import { RUN_SENTENCES, type StopCause, stoppedRun } from "./runs";
import { pause } from "./wait";

const OWN_TIME_MS = 30_000;
/** The waits between two looks at the operation; the last one holds from then on. */
const LOOKS_MS = [200, 400, 800, 2_000] as const;
/** The waits before each question after an operation whose start was not answered. */
const FINDS_MS = [0, 1_000, 2_000] as const;
/** How many looks in a row may go unanswered. */
const MAX_LOST = 5;

export const DDL_SENTENCES = Object.freeze({
  notTaken:
    "The connection was lost while the statement was sent, and Spanner knows no such schema change. Look at the schema before you run it again.",
  goesOn: (id: string) =>
    `The schema change goes on in Spanner as operation ${id}. It is not cancelled by the time limit.`,
  goesOnClosed: (id: string) => `The schema change goes on in Spanner as operation ${id}.`,
  notConfirmed: (id: string) =>
    `Spanner was asked to cancel the schema change and has not confirmed it. Operation ${id}.`,
  notSaid: (id: string) =>
    `Spanner has not said what became of the schema change. It may go on as operation ${id}. Look at the schema before you run it again.`,
  refused: (words: string, id: string) =>
    `${asSentence(words)} The schema change may go on in Spanner as operation ${id}. Look at the schema before you run it again.`,
  lost: (id: string) =>
    `The connection was lost while the schema was being changed. The change may go on in Spanner as operation ${id}. Look at the schema before you run it again.`,
  cancelled: "The schema change was cancelled.",
  made: "The schema change was already made.",
});
const S = DDL_SENTENCES;

const own = () => ({ deadline: Date.now() + OWN_TIME_MS, signal: NEVER });
/** Whether a stop asks the server to end the change; a time that ran out and a close leave it to go on. */
const isAsked = (cause: StopCause | undefined): boolean => cause === "cancel" || cause === "caller";

class SchemaChange {
  private readonly id = `libredb_${randomBytes(16).toString("hex")}`;
  /** The server was asked to cancel the change. */
  private asked = false;

  constructor(
    private readonly input: LaneInput,
    private readonly database: string,
  ) {}

  async start(): Promise<LaneAnswer> {
    const { run } = this.input;
    if (run.stopping.aborted) throw this.over(true, RUN_SENTENCES.neverSent);
    this.keepLate();
    const begun = await this.begin();
    const ended = begun.done ? begun : await this.wait();
    const { error } = ended;
    if (error !== undefined && error !== null) throw this.failed(error);
    run.over({ stopped: false, sentence: S.made });
    return {
      results: [rowsSource([], [])],
      warnings: run.stopping.aborted ? [{ message: S.made, severity: "info" }] : [],
      pageApplied: false,
    };
  }

  /** What is told where no end is known in time follows what stopped the run. */
  private keepLate(): void {
    const { run } = this.input;
    run.late = S.notSaid(this.id);
    run.stopping.addEventListener("abort", () => (run.late = this.left()), { once: true });
  }

  private left(): string {
    const { cause } = this.input.run;
    if (isAsked(cause)) return this.asked ? S.notConfirmed(this.id) : S.notSaid(this.id);
    return cause === "close" ? S.goesOnClosed(this.id) : S.goesOn(this.id);
  }

  private async begin(): Promise<Operation> {
    const { client, statement, run } = this.input;
    const request = { database: this.database, statements: [statement.text] as const, operation_id: this.id };
    try {
      return await client.call("UpdateDatabaseDdl", request, { ...own(), signalUntilSent: run.stopping });
    } catch (error) {
      if (wasUnsent(error) && run.stopping.aborted) throw this.over(true, RUN_SENTENCES.neverSent);
      if (wasUnsent(error) || isDefinite(error)) {
        run.over({ stopped: false });
        throw placedIn(error, statement.text);
      }
    }
    return this.find();
  }

  private look(): Promise<Operation> {
    return this.input.client.call("GetOperation", { name: `${this.database}/operations/${this.id}` }, own());
  }

  /** The operation of a start that was not answered. */
  private async find(): Promise<Operation> {
    const { run, pace } = this.input;
    let isUnknownThere = true;
    for (const wait of FINDS_MS) {
      // oxlint-disable-next-line no-await-in-loop -- the start may still be on its way, so it is asked for over time.
      await pause(wait * pace);
      try {
        // oxlint-disable-next-line no-await-in-loop -- as above.
        return await this.look();
      } catch (error) {
        isUnknownThere &&= error instanceof SpannerError && error.facts.code === CODE.NOT_FOUND;
      }
    }
    run.over({ stopped: false });
    throw new SpannerError("connection", isUnknownThere ? S.notTaken : S.lost(this.id));
  }

  private async wait(): Promise<Operation> {
    const { client, run, pace } = this.input;
    let lost = 0;
    for (let look = 0; ; look += 1) {
      const wait = LOOKS_MS[Math.min(look, LOOKS_MS.length - 1)] as number;
      if (run.stopping.aborted) {
        if (!isAsked(run.cause)) throw this.over(false, this.left());
        if (!this.asked) {
          this.asked = true;
          run.late = this.left();
          look = 0;
          // Whether it was heard is seen in the operation alone.
          // oxlint-disable-next-line no-await-in-loop -- the cancel goes out once, before the next look.
          await client
            .call("CancelOperation", { name: `${this.database}/operations/${this.id}` }, own())
            .catch(() => undefined);
        }
        // oxlint-disable-next-line no-await-in-loop -- each look follows the one before it.
        await pause(wait * pace);
        // oxlint-disable-next-line no-await-in-loop -- as above.
      } else await pause(wait * pace, run.stopping);
      try {
        // oxlint-disable-next-line no-await-in-loop -- as above.
        const operation = await this.look();
        lost = 0;
        if (operation.done) return operation;
      } catch (error) {
        lost += 1;
        if (error instanceof SpannerError && isDefinite(error)) {
          const sentence = S.refused(error.message, this.id);
          run.over({ stopped: false, sentence });
          throw new SpannerError(error.kind, sentence, error.facts);
        }
        if (lost === MAX_LOST) {
          run.over({ stopped: false, sentence: S.lost(this.id) });
          throw new SpannerError("connection", S.lost(this.id));
        }
      }
    }
  }

  private failed({ code, message }: { readonly code: number; readonly message: string }): Error {
    const { client, run, statement } = this.input;
    if (code === CODE.CANCELLED && run.stopping.aborted) return this.over(true, S.cancelled);
    run.over({ stopped: false });
    return placedIn(client.refusal(code, message), statement.text) as Error;
  }

  private over(stopped: boolean, sentence: string): Error {
    this.input.run.over({ stopped, sentence });
    return stoppedRun(stopped, sentence);
  }
}

export function runSchemaChange(input: LaneInput, database: string): Promise<LaneAnswer> {
  return new SchemaChange(input, database).start();
}
