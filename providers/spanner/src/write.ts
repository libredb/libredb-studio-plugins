/**
 * A statement that writes: begin, statement and commit as three calls, so the transaction can be rolled back at any
 * time before the commit, and nothing is answered before the commit was.
 *
 * Two rules hold everything here. No commit is sent once the run was stopped. And once a commit may have reached the
 * server, only a commit that succeeds says what became of the write: the statement is not run again behind it, and any
 * other answer is told as not known.
 */
import { rowsSource } from "@libredb/provider-sdk/calls";
import { asSentence, SpannerError, wasUnsent } from "./errors";
import { type LaneAnswer, type LaneInput, NEVER, NOTHING_WRITTEN } from "./lane";
import { CODE, isDefinite, placedIn } from "./refusals";
import { columnsOf, RowAssembler } from "./rows";
import { END_WAIT_MS, RUN_SENTENCES, stoppedRun } from "./runs";
import type { Session } from "./sessions";
import { pause } from "./wait";

const MAX_ATTEMPTS = 4;
const AGAIN_MS = [250, 500, 1_000] as const;
/** The longest wait the server may ask for before an aborted transaction is sent again. */
const MAX_ASKED_MS = 5_000;
const MAX_RETURNED_BYTES = 16_777_216;
const OWN_TIME_MS = 30_000;

export const WRITE_SENTENCES = Object.freeze({
  returned:
    "The statement returns more than 16 MiB. It was rolled back and nothing was written. Return fewer rows or columns.",
  rolledBack: `The statement was rolled back. ${NOTHING_WRITTEN}`,
  notConfirmed: `Spanner did not confirm the rollback. ${NOTHING_WRITTEN}`,
  onItsWay: "The commit was already on its way. The write may have been made. Look before you run it again.",
  unknown:
    "The connection was lost while the write was being committed. The write may have been made. Look before you run it again.",
  aborted: `Spanner aborted the transaction four times because of other writes. ${NOTHING_WRITTEN}`,
  made: "The stop came after the commit was sent, and the write is made.",
  mutations: "Split the statement by a range of the key.",
});
const S = WRITE_SENTENCES;

interface Written {
  readonly fields: NonNullable<Parameters<typeof columnsOf>[0]>;
  readonly rows: readonly (readonly unknown[])[];
  readonly changed: number | undefined;
}

type Outcome =
  | { readonly kind: "made" }
  | { readonly kind: "aborted"; readonly error: SpannerError }
  /** The commit never left or was refused: nothing is written. */
  | { readonly kind: "refused"; readonly error: unknown }
  | { readonly kind: "unknown" };

const own = () => ({ deadline: Date.now() + OWN_TIME_MS, signal: NEVER });

class Write {
  private session: Session | undefined;

  constructor(private readonly input: LaneInput) {}

  async start(): Promise<LaneAnswer> {
    for (let attempt = 1; ; attempt += 1) {
      // oxlint-disable-next-line no-await-in-loop -- an aborted transaction is sent again only once it is over.
      const answer = await this.attempt(attempt);
      if (answer instanceof SpannerError) {
        // oxlint-disable-next-line no-await-in-loop -- as above.
        await this.waitAgain(attempt, answer);
      } else return answer;
    }
  }

  /** One transaction: its answer, or the server's word that it was aborted. */
  private async attempt(attempt: number): Promise<LaneAnswer | SpannerError> {
    const { run, statement } = this.input;
    run.late = S.notConfirmed;
    if (run.stopping.aborted) throw this.over(true, attempt === 1 ? RUN_SENTENCES.neverSent : NOTHING_WRITTEN);
    const transaction = await this.begin();
    if (run.stopping.aborted) throw await this.rolledBack(transaction);
    let written: Written;
    try {
      written = await this.send(transaction);
    } catch (error) {
      if (run.stopping.aborted) throw await this.rolledBack(transaction);
      if (isAborted(error)) return error;
      throw await this.failed(transaction, placedIn(error, statement.text));
    }
    if (run.stopping.aborted) throw await this.rolledBack(transaction);
    run.late = S.onItsWay;
    const outcome = await this.commit(transaction);
    switch (outcome.kind) {
      case "made":
        return this.answer(written);
      case "aborted":
        return outcome.error;
      case "refused":
        run.late = S.notConfirmed;
        if (run.stopping.aborted) throw await this.rolledBack(transaction);
        throw await this.failed(transaction, outcome.error);
      case "unknown":
        throw this.unknown(transaction);
    }
  }

  private async begin(): Promise<Uint8Array> {
    const { client, sessions, run, deadline } = this.input;
    const attempt = async (renewed: boolean): Promise<Uint8Array> => {
      try {
        this.session ??= await sessions.take("statement", { deadline, signal: run.stopping });
      } catch (error) {
        throw run.stopping.aborted ? this.over(true, RUN_SENTENCES.neverSent) : this.finish(error);
      }
      if (run.stopping.aborted) throw this.over(true, RUN_SENTENCES.neverSent);
      const { session } = this;
      try {
        const { id } = await client.call(
          "BeginTransaction",
          { session: session.name, options: { read_write: {} } },
          { ...own(), signalUntilSent: run.stopping },
        );
        return id;
      } catch (error) {
        if (error instanceof SpannerError && error.facts.sessionGone === true) {
          sessions.forget(session);
          this.session = undefined;
          if (!renewed && !run.stopping.aborted) return attempt(true);
        }
        // A transaction may stand open there whose id nobody has, and its session's end is its end.
        this.letGo(isDefinite(error) || wasUnsent(error));
        if (run.stopping.aborted) throw this.over(true, NOTHING_WRITTEN);
        throw this.finish(notWritten(error));
      }
    };
    return attempt(false);
  }

  private async send(transaction: Uint8Array): Promise<Written> {
    const { client, run, statement, deadline, budgetFor } = this.input;
    const budget = budgetFor(MAX_RETURNED_BYTES, new SpannerError("byte-budget-refusal", S.returned));
    const stream = client.stream(
      {
        session: (this.session as Session).name,
        sql: statement.text,
        transaction: { id: transaction },
        seqno: 1,
        last_statement: true,
      },
      { deadline: deadline + END_WAIT_MS, signal: run.stopping },
      budget,
    );
    const first = await stream.read();
    const fields = first?.fields ?? [];
    const assembler = new RowAssembler(fields);
    const rows: unknown[][] = [];
    let changed: number | undefined;
    for (let part = first; part !== undefined;) {
      for (const row of assembler.take(part)) rows.push(row);
      changed = part.changedRows ?? changed;
      // oxlint-disable-next-line no-await-in-loop -- the parts of one answer come one after the other.
      part = await stream.read();
    }
    if (!assembler.isWhole)
      throw new SpannerError("connection", "Spanner's answer ended before its last row was whole.");
    return { fields, rows, changed };
  }

  /** Commits, and once more where the answer was lost, since the same commit again answers as the first one did. */
  private async commit(transaction: Uint8Array): Promise<Outcome> {
    const { client, run } = this.input;
    const request = { session: (this.session as Session).name, transaction_id: transaction };
    try {
      await client.call("Commit", request, { ...own(), signalUntilSent: run.stopping });
      return { kind: "made" };
    } catch (error) {
      if (isAborted(error)) return { kind: "aborted", error };
      if (wasUnsent(error) || isDefinite(error)) return { kind: "refused", error };
    }
    // The first one may never have arrived, and then a second one would write after the stop.
    if (run.stopping.aborted) return { kind: "unknown" };
    try {
      await client.call("Commit", request, { ...own(), signalUntilSent: run.stopping });
      return { kind: "made" };
    } catch {
      // Whatever it says is said of a transaction the first commit may have ended.
      return { kind: "unknown" };
    }
  }

  private answer({ fields, rows, changed }: Written): LaneAnswer {
    const { run, statement } = this.input;
    this.letGo(true);
    run.over({ stopped: false, sentence: S.made });
    return {
      results: [rowsSource(columnsOf(fields, statement.dialect), rows, changed)],
      warnings: run.stopping.aborted ? [{ message: S.made, severity: "info" }] : [],
      pageApplied: false,
    };
  }

  private async waitAgain(attempt: number, { facts }: SpannerError): Promise<void> {
    const { run, deadline, pace } = this.input;
    if (attempt === MAX_ATTEMPTS && !run.stopping.aborted) {
      this.letGo(true);
      throw this.finish(new SpannerError("query", S.aborted, { code: CODE.ABORTED }));
    }
    const asked = facts.retryAfterMs;
    const wait = asked !== undefined && asked >= 0 && asked <= MAX_ASKED_MS ? asked : AGAIN_MS[attempt - 1];
    await pause(Math.min((wait ?? 0) * pace, Math.max(0, deadline - Date.now())), run.stopping);
    if (run.stopping.aborted) {
      this.letGo(true);
      throw this.over(true, NOTHING_WRITTEN);
    }
  }

  /** Rolls back and answers whether the server said so, or that the transaction is over already. */
  private async rollback(transaction: Uint8Array): Promise<boolean> {
    const request = { session: (this.session as Session).name, transaction_id: transaction };
    const ask = async (again: boolean): Promise<boolean> => {
      try {
        await this.input.client.call("Rollback", request, own());
        return true;
      } catch (error) {
        return isOver(error) || (again && !isDefinite(error) && ask(false));
      }
    };
    return ask(true);
  }

  /** The end of a stopped write no commit was sent for: rolled back first, then its session deleted. */
  private async rolledBack(transaction: Uint8Array): Promise<Error> {
    const confirmed = await this.rollback(transaction);
    this.letGo(false);
    return this.over(confirmed, confirmed ? S.rolledBack : S.notConfirmed);
  }

  /** The failure of a write no commit was made for; the transaction is rolled back before it is told. */
  private async failed(transaction: Uint8Array, error: unknown): Promise<unknown> {
    const confirmed = await this.rollback(transaction);
    this.letGo(confirmed);
    if (this.input.run.stopping.aborted) return this.over(confirmed, confirmed ? S.rolledBack : S.notConfirmed);
    return this.finish(notWritten(error));
  }

  private unknown(transaction: Uint8Array): Error {
    const { run, sessions } = this.input;
    // Ends a transaction the commit never reached, and does nothing to one it did.
    // Nobody else is given the session while the end of the commit is not known.
    sessions.dropBehind(this.session as Session, this.rollback(transaction));
    this.session = undefined;
    if (run.stopping.aborted) return this.over(false, S.onItsWay);
    return this.finish(new SpannerError("connection", S.unknown));
  }

  private letGo(isQuiet: boolean): void {
    const { sessions } = this.input;
    const { session } = this;
    this.session = undefined;
    if (session === undefined) return;
    if (isQuiet) sessions.release(session);
    else void sessions.drop(session);
  }

  private over(stopped: boolean, sentence: string): Error {
    this.input.run.over({ stopped, sentence });
    this.letGo(true);
    return stoppedRun(stopped, sentence);
  }

  private finish<T>(error: T): T {
    this.input.run.over({ stopped: false });
    return error;
  }
}

/** The failure of a write no commit was made for, with what that means for the data. */
function notWritten(error: unknown): unknown {
  if (!(error instanceof SpannerError) || error.message === S.returned) return error;
  const split = /mutations/i.test(error.message) ? ` ${S.mutations}` : "";
  return new SpannerError(error.kind, `${asSentence(error.message)}${split} ${NOTHING_WRITTEN}`, error.facts);
}

const isAborted = (error: unknown): error is SpannerError =>
  error instanceof SpannerError && error.facts.code === CODE.ABORTED;

/** Whether the server says of a transaction that it has ended it, or knows none such. */
const isOver = (error: unknown): boolean =>
  error instanceof SpannerError && (error.facts.code === CODE.ABORTED || error.facts.code === CODE.NOT_FOUND);

export function runWrite(input: LaneInput): Promise<LaneAnswer> {
  return new Write(input).start();
}
