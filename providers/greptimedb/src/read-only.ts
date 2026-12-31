/**
 * The read-only gate. The server has no read-only session, so on a read-only connection the package reads a statement
 * itself and sends only what it knows as a read.
 *
 * It is closed: a statement begins with a word of the list below, holds none of the words no read needs, and calls only
 * functions of a list (functions.ts), or it is refused. A name is a call wherever a bracket stands behind it, except
 * where the name is given there: to a query in WITH, or with its columns to a table. A function with an effect is
 * refused in those places too.
 *
 * PromQL is held to the functions with an effect alone, also in a query of WITH: the server knows no function there but
 * PromQL's own.
 *
 * A view that names such a function needs no rule: the server does not run the function there.
 */
import { refusedBeforeSend } from "./errors";
import { EFFECTS, GRAMMAR_WORDS, READS } from "./functions";
import { shownSentence } from "./shown";
import { NAME, NUMBER, type Pieces, SIGN, TEXT, WORD } from "./text";

const ENDING = "and this connection is read-only";
const NOT_RUN = "Nothing was run.";

const QUERIES = new Set(["SELECT", "WITH", "VALUES"]);
const READING = new Set([...QUERIES, "SHOW", "DESC", "DESCRIBE", "TQL"]);
const TQL_FORMS = new Set(["EVAL", "EVALUATE", "EXPLAIN", "ANALYZE"]);
/** What SHOW CREATE may show. */
const SHOWN_CREATED = new Set(["TABLE", "VIEW", "FLOW", "DATABASE"]);
/** The words no read needs; a column of such a name can stand in quotes. */
const NEVER = new Set(["INTO", "INSERT", "DELETE", "UPDATE", "COPY", "ADMIN", "DROP", "CREATE", "ALTER", "TRUNCATE"]);
/** The words behind which a query in brackets is a table, and may name its columns. */
const BEFORE_TABLE = new Set(["from", "join"]);
/** What may follow the digits of a number without a space: an exponent, or the digits of a binary value. */
const REST_OF_NUMBER = /^(?:E\d*|X[\dA-F]+)$/;
const MAX_SHOWN = 60;

const shown = (word: string): string => shownSentence(word.slice(0, MAX_SHOWN).toWellFormed());

/** What the next piece of a list of queries behind WITH has to be, or "none" where no such list is being read. */
type Awaited = "none" | "name" | "columns or AS" | "AS" | "query" | "comma";

/** One pair of brackets, or the whole statement. */
interface Group {
  isEmpty: boolean;
  /** Whether it stands where a table does. */
  readonly isTablePlace: boolean;
  /** Whether a name behind it may name its columns: a query where a table stands, or the arguments of a function. */
  isTable: boolean;
  awaited: Awaited;
  /** How a query of WITH is read: "start" until its first word, "TQL" up to the end of its first brackets, then "PromQL". */
  language: "SQL" | "start" | "TQL" | "PromQL";
}

/** One reading of the pieces of one statement. */
class Reading {
  private readonly groups: Group[] = [
    { isEmpty: true, isTablePlace: false, isTable: false, awaited: "none", language: "SQL" },
  ];
  /** The brackets that closed last. */
  private closed: Group | undefined;
  /** Where the reading of the pieces begins: a bracket there stands behind no name. */
  private from = 0;

  constructor(private readonly pieces: Pieces) {}

  /** Why the statement is not known as a read, or undefined where it is one. */
  refusal(): string | undefined {
    while (this.isSign(this.from, ";")) this.from += 1;
    if (this.word(this.from) === "EXPLAIN") this.from = this.behindExplain(this.from + 1);
    let first = this.from;
    while (this.isSign(first, "(")) first += 1;
    const word = this.word(first);
    if (!READING.has(word)) return this.notARead(first);
    if (word === "TQL") {
      if (!TQL_FORMS.has(this.word(first + 1))) return this.notARead(first);
      const effect = effectIn(this.pieces.text);
      if (effect !== undefined) return `This text names ${effect}, which does more than read, ${ENDING}. ${NOT_RUN}`;
    }
    if (word === "SHOW" && this.word(first + 1) === "CREATE" && SHOWN_CREATED.has(this.word(first + 2))) {
      this.from = first + 3;
    }
    for (let at = this.from; at < this.pieces.kinds.length; at += 1) {
      const said = this.read(at);
      if (said !== undefined) return said;
    }
    return undefined;
  }

  private piece(at: number): string {
    const { text, starts, ends } = this.pieces;
    return text.slice(starts[at], ends[at]);
  }

  private isKind(at: number, kind: number): boolean {
    return this.pieces.kinds[at] === kind;
  }

  private isSign(at: number, sign: string): boolean {
    return this.isKind(at, SIGN) && this.piece(at) === sign;
  }

  /** The bare word at `at` in capitals, or an empty text where none stands there. */
  private word(at: number): string {
    return this.isKind(at, WORD) ? this.piece(at).toUpperCase() : "";
  }

  private behindExplain(from: number): number {
    let at = from;
    while (/^(?:ANALYZE|VERBOSE)$/.test(this.word(at))) at += 1;
    return this.word(at) === "FORMAT" && this.word(at + 1) !== "" ? at + 2 : at;
  }

  private notARead(at: number): string {
    const word = this.word(at);
    const subject = word === "" ? "This text" : shown(word);
    return `${subject} is not a read this package knows, ${ENDING}: turn off Read-only in its settings to run it. ${NOT_RUN}`;
  }

  /** Reads one piece, and answers why it may not stand there. */
  private read(at: number): string | undefined {
    const group = this.groups.at(-1) as Group;
    const word = this.word(at);
    const said = word === "" ? undefined : this.refusalOfWord(at, word, group);
    if (said !== undefined) return said;
    if (this.isSign(at, "(")) return this.open(at, group);
    if (this.isSign(at, ")")) {
      this.close();
      return undefined;
    }
    if (group.isEmpty) {
      group.isEmpty = false;
      group.isTable ||= group.isTablePlace && QUERIES.has(word);
      if (group.language === "start") group.language = word === "TQL" ? "TQL" : "SQL";
      if (word === "WITH") {
        group.awaited = "name";
        return undefined;
      }
    }
    if (group.awaited !== "none") group.awaited = this.awaitedBehind(at, group.awaited);
    return undefined;
  }

  private refusalOfWord(at: number, word: string, group: Group): string | undefined {
    const { starts, ends } = this.pieces;
    const isJoined = this.isKind(at - 1, NUMBER) && ends[at - 1] === starts[at] && !REST_OF_NUMBER.test(word);
    if (isJoined && group.language !== "PromQL") {
      return `A number stands in front of ${shown(word)} without a space, which can be read in two ways, ${ENDING}. ${NOT_RUN}`;
    }
    const isCall = this.isSign(at + 1, "(") && READS.has(word.toLowerCase());
    return NEVER.has(word) && !isCall ? this.notARead(at) : undefined;
  }

  /** What a list behind WITH awaits behind the piece at `at`, which is no bracket. */
  private awaitedBehind(at: number, awaited: Awaited): Awaited {
    const word = this.word(at);
    if (awaited === "name") {
      if (word === "RECURSIVE") return "name";
      return this.isKind(at, WORD) || this.isKind(at, NAME) ? "columns or AS" : "none";
    }
    if ((awaited === "columns or AS" || awaited === "AS") && word === "AS") return "query";
    return awaited === "comma" && this.isSign(at, ",") ? "name" : "none";
  }

  /** The name in front of the bracket at `at` in small letters, or undefined where none stands there. */
  private nameBefore(at: number): string | undefined {
    if (at === this.from) return undefined;
    const piece = this.piece(at - 1);
    if (this.isKind(at - 1, WORD)) return piece.toLowerCase();
    if (!this.isKind(at - 1, NAME) && !this.isKind(at - 1, TEXT)) return undefined;
    const quote = piece[0] as string;
    return piece
      .slice(1, -1)
      .replaceAll(quote + quote, quote)
      .toLowerCase();
  }

  private open(at: number, group: Group): string | undefined {
    const name = this.nameBefore(at);
    if (name !== undefined && EFFECTS.has(name)) {
      return `This text calls ${name}, which does more than read, ${ENDING}. ${NOT_RUN}`;
    }
    const { awaited } = group;
    const isGiven = awaited === "columns or AS" || awaited === "query" || group.language === "PromQL";
    if (name !== undefined && !isGiven && !this.isKnown(at, name)) {
      return `This text calls ${shown(name)}, which this package does not know, ${ENDING}. ${NOT_RUN}`;
    }
    if (awaited === "columns or AS") group.awaited = "AS";
    else group.awaited = awaited === "query" ? "comma" : "none";
    const isTablePlace =
      name === undefined
        ? this.isSign(at - 1, ",") || (this.isSign(at - 1, "(") && group.isTablePlace)
        : BEFORE_TABLE.has(name);
    group.isEmpty = false;
    this.groups.push({
      isEmpty: true,
      isTablePlace,
      isTable: name !== undefined && READS.has(name),
      awaited: "none",
      language: awaited === "query" ? "start" : group.language === "PromQL" ? "PromQL" : "SQL",
    });
    return undefined;
  }

  /** Whether the name in front of the bracket at `at` is that of a function that reads, or no call. */
  private isKnown(at: number, name: string): boolean {
    if (READS.has(name) || (this.isKind(at - 1, WORD) && GRAMMAR_WORDS.has(name))) return true;
    // The columns of a table stand behind the name it is given.
    if (this.word(at - 2) === "AS" || (this.isSign(at - 2, ")") && this.closed?.isTable === true)) return true;
    let head = this.word(at - 2) === "FORMAT" ? at - 3 : at - 1;
    while (this.word(head) === "VERBOSE") head -= 1;
    return TQL_FORMS.has(this.word(head)) && this.word(head - 1) === "TQL";
  }

  private close(): void {
    if (this.groups.length === 1) return;
    this.closed = this.groups.pop() as Group;
    // Brackets around a query are the query, where they stand as a table.
    const outer = this.groups.at(-1) as Group;
    outer.isTable ||= outer.isTablePlace && this.closed.isTable;
    if (outer.language === "TQL") outer.language = "PromQL";
  }
}

/** A function with an effect that `text` names anywhere: for PromQL, which is not read in pieces. */
function effectIn(text: string): string | undefined {
  const names = new Set(text.toLowerCase().match(/\w+/g));
  return [...EFFECTS].find((name) => names.has(name));
}

/** Why the one statement of `pieces` is not known as a read, or undefined where it is one. */
export function whyNoRead(pieces: Pieces): string | undefined {
  return new Reading(pieces).refusal();
}

/** Refuses what is not known as a read on a read-only connection, before anything is sent. */
export function refuseWrite(isReadOnly: boolean, pieces: Pieces): void {
  const said = isReadOnly ? whyNoRead(pieces) : undefined;
  if (said !== undefined) throw refusedBeforeSend(said);
}
