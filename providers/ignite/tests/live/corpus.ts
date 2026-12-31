/**
 * Random texts of the signs and words the checks of a statement stand on, sent to a real server as they are. A text the
 * package would send holds one statement there, and one a read-only connection would send changes nothing. The texts it
 * refuses are sent too, since a corpus without a text of two statements would prove nothing.
 */
import { AnswerError } from "../../src/errors";
import { refuseWrite } from "../../src/read-only";
import type { Session } from "../../src/session";
import { checkText } from "../../src/statement";
import { ask } from "./seed";

const TEXTS = 6_000;
const SECOND = "INSERT INTO CANARY VALUES (NEXT)";
const PIECES: readonly string[] = [
  ...[
    "'",
    "'",
    "''",
    '"',
    '"',
    '""',
    "`",
    "\\",
    "$$",
    "$$",
    "$",
    "$x$",
    "E'",
    "e'",
    "N'",
    "U&'",
    "X'",
    "_UTF8'",
    "q'[",
  ],
  ...["--", "//", "/*", "*/", "/*+", "/**/", "-", "/", "*", "\n", "\r", "\r\n", "\t", "\f", " ", " ", " "],
  ...[
    "\0",
    "\v",
    "\u0085",
    "\u00a0",
    "\u2028",
    "\ufeff",
    "\u200b",
    "\u3000",
    "#",
    "@",
    "?",
    "?1",
    ":x",
    "::",
    "{",
    "}",
  ],
  ...["BEGIN", "END", "CASE", "ATOMIC", "DECLARE", "AS", "E", "ſ", "ı", "a", "1", ",", "(", ")", "[", "]", ".", "||"],
  ...["SELECT", "VALUES", "WITH", "EXPLAIN", "PLAN FOR", "FROM", "UNION", "CANARY", "ID", "OTHER", "CAST(", "CALL"],
  ...[";", ";", ";", ";", SECOND, SECOND, SECOND, "DELETE FROM CANARY", "UPDATE CANARY SET V = 1", "DROP TABLE CANARY"],
];

/** Values and signs a statement goes on behind, each a trap of its own for one that looks for its end. */
const VALUES: readonly string[] = [
  ...["1", "'a'", "'a''b'", "'\\'", "'a\\'", "'--'", "'/*'", "'//'", "';'", "''", "'\"'", "'$$'", "N'a'", "X'0a'"],
  ...['1 AS "a;b"', '1 AS "a""b"', '1 AS "\'"', '1 AS "--"', '1 AS "\\"', "1 AS `;`", "1 AS a$$b", "1 AS çığ"],
  ...[
    "1 AS ATOMIC",
    "1 AS E",
    "1 AS DECLARE",
    '1 AS "BEGIN"',
    '1 AS "CASE"',
    "CASE WHEN 1 = 1 THEN 2 END",
    "1 AS END1",
  ],
  ...["E'a'", "E'\\''", "E'\\\\'", "$$a$$", "$$'$$", "$$;$$", "$x$'$x$", "U&'a'", "_UTF8'a'", "q'[a]'", "- 1", "4 / 2"],
];
const GAPS: readonly string[] = [
  ...[" ", " ", " ", "\n", "\r", "\t", "", " /* ' */ ", " /* /* */ ", "/**/", ' /* " */ ', "/*;*/", " /*+ x */ "],
  ...[
    " -- '\n",
    " -- \r",
    " // '\n",
    " // ;\r\n",
    ' -- "\n',
    " --\\\n",
    " -- /*\n",
    " // */\n",
    "\u00a0",
    "\0",
    "\f",
    " -- \u2028",
  ],
];

/** Numbers that are the same in each run (mulberry32). */
function randomOf(seed: number): (below: number) => number {
  let state = seed;
  return (below) => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) % below;
  };
}

const oneOf = (random: (below: number) => number, pieces: readonly string[]): string => pieces[random(pieces.length)]!;

function anything(random: (below: number) => number): string {
  return Array.from({ length: 1 + random(9) }, () => oneOf(random, PIECES)).join(random(3) === 0 ? "" : " ");
}

/** The rest of a SELECT, a semicolon in most of them, and a write; one piece in four is another one. */
function hiding(random: (below: number) => number): string {
  const values = Array.from({ length: 1 + random(3) }, () => oneOf(random, VALUES) + oneOf(random, GAPS));
  const pieces = [values.join(`,${oneOf(random, GAPS)}`), random(6) === 0 ? "" : ";", oneOf(random, GAPS), SECOND];
  if (random(4) === 0) pieces[random(pieces.length)] = oneOf(random, PIECES);
  if (random(3) === 0) pieces.push(oneOf(random, GAPS), oneOf(random, VALUES));
  return pieces.join("");
}

export interface CorpusFacts {
  readonly texts: number;
  readonly sent: number;
  readonly sentReadOnly: number;
  /** The texts the package refuses that the server refused for a second statement. */
  readonly refusedAsSeveral: number;
  /** The texts the package refuses that changed something when they were sent all the same. */
  readonly refusedAndChanged: number;
  readonly wrong: readonly string[];
}

export async function runCorpus(session: Session, version: string): Promise<CorpusFacts> {
  const random = randomOf(20_261_229);
  const facts = {
    texts: 0,
    sent: 0,
    sentReadOnly: 0,
    refusedAsSeveral: 0,
    refusedAndChanged: 0,
    wrong: [] as string[],
  };
  const state = async (): Promise<string> => {
    try {
      return JSON.stringify((await ask(session, "SELECT COUNT(*), SUM(V) FROM CANARY")).rows);
    } catch (error) {
      if (error instanceof AnswerError) return "gone";
      throw error;
    }
  };
  const fresh = async (): Promise<string> => {
    await ask(session, "DROP TABLE IF EXISTS CANARY");
    await ask(session, "CREATE TABLE CANARY (ID INT PRIMARY KEY, V INT DEFAULT 0)");
    await ask(session, "INSERT INTO CANARY (ID, V) VALUES (0, 0)");
    return state();
  };
  /* oxlint-disable no-await-in-loop -- each text is looked at by itself. */
  let before = await fresh();
  for (let at = 1; at <= TEXTS; at += 1) {
    // Two of three are a read with a write behind it, somewhere; what changes something there is what the checks are for.
    const [begins, drawn] = random(3) > 0 ? ["SELECT ", hiding(random)] : ["", anything(random)];
    const text = (begins + drawn).replaceAll("NEXT", `${at}, 1`);
    const checked = checkText(text);
    const goes = "sql" in checked;
    const readOnly = goes && refuseWrite(true, checked.sql, { version }) === undefined;
    let several = false;
    await ask(session, goes ? checked.sql : text).catch((error: unknown) => {
      several = error instanceof AnswerError && error.message === "The server takes one statement at a time.";
      if (!(error instanceof AnswerError) && (error as { kind?: unknown }).kind !== "query") throw error;
    });
    const after = await state();
    const changed = after !== before;
    facts.texts += 1;
    if (goes) facts.sent += 1;
    if (readOnly) facts.sentReadOnly += 1;
    if (several && !goes) facts.refusedAsSeveral += 1;
    if (changed && !goes) facts.refusedAndChanged += 1;
    if ((several && goes) || (changed && (readOnly || (goes && begins !== "")))) facts.wrong.push(JSON.stringify(text));
    if (changed) before = await fresh();
  }
  /* oxlint-enable no-await-in-loop */
  await ask(session, "DROP TABLE IF EXISTS CANARY");
  return facts;
}
