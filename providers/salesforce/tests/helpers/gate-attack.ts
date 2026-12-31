/**
 * Texts joined at random from SOQL's words, strings, numbers and signs, often with nothing between them, put to the
 * gate and to a second reader that shares nothing with it. The second reader takes the strings out and looks for a
 * `FOR`, an `UPDATE` or an `ALL ROWS` that is no part of a name; it also ends a number at its last digit, as a reader
 * may. It is run in a process of its own: `bun gate-attack.ts <texts>` prints what it found.
 */
import { SalesforceError } from "../../src/errors";
import { readStatement } from "../../src/gate";

const PIECES: readonly string[] = [
  ..."SELECT Id FROM Account WHERE Name LIMIT AND a b_1 x1 USD5000 LAST_N_DAYS null COUNT IN ORDER BY View".split(" "),
  ..."FOR VIEW REFERENCE for Update UPDATE TRACKING VIEWSTAT ALL ROWS For__c Update1 forUpdate".split(" "),
  ..."1 10 1.5 1e3 1E 2026-01-01 2026-01-01T10:00:00Z 10:00:00 :30 0".split(" "),
  ..."'x' 'FOR VIEW' '\\' ' '\\'' '\\\\' '' ' \\ 'a".split(" "),
  ...'( ) , . = < > ! : + - ; " * // -- /* é'.split(" "),
];
const SPACES = ["", "", "", " ", " ", "\n", "\t"];

/** Numbers that are the same in every run, so a text that is found is found again. */
function randomOf(seed: number): () => number {
  let state = seed;
  return () => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    return state / 4_294_967_296;
  };
}

/** What the second reader finds of a clause that changes something, or null. */
export function clauseIn(text: string): string | null {
  const bare = text.replace(/'(?:[^'\\]|\\[^])*'/g, "''");
  const found =
    /(?:^|[^A-Za-z0-9_.])(?:[0-9][0-9A-Za-z_.:+-]*?)?(?:for|update)(?![A-Za-z0-9_])/i.exec(bare) ??
    /(?:^|[^A-Za-z0-9_])\s*\.\s*(?:for|update)(?![A-Za-z0-9_])/i.exec(bare) ??
    /\.\s+(?:for|update)(?![A-Za-z0-9_])/i.exec(bare) ??
    /(?:^|[^A-Za-z0-9_.])[A-Za-z]{3}[0-9]+(?:for|update)\s+(?:view|reference|update|tracking|viewstat)\b/i.exec(bare) ??
    /(?:^|[^A-Za-z0-9_.])all\s+rows(?![A-Za-z0-9_])/i.exec(bare);
  return found === null ? null : found[0];
}

export interface AttackResult {
  readonly passed: number;
  readonly refused: number;
  /** The texts that passed with a clause in them. */
  readonly missed: readonly string[];
}

export function attack(texts: number): AttackResult {
  const random = randomOf(20_261_230);
  const pick = (from: readonly string[]) => from[Math.floor(random() * from.length)] as string;
  let [passed, refused] = [0, 0];
  const missed: string[] = [];
  for (let each = 0; each < texts; each += 1) {
    let text = "SELECT Id FROM Account";
    const length = 1 + Math.floor(random() * 6);
    for (let piece = 0; piece < length; piece += 1) text += pick(SPACES) + pick(PIECES);
    try {
      const { statement } = readStatement(text);
      passed += 1;
      if (clauseIn(statement) !== null) missed.push(text);
    } catch (error) {
      if (!(error instanceof SalesforceError)) throw error;
      refused += 1;
    }
  }
  return { passed, refused, missed: missed.slice(0, 20) };
}

if (import.meta.main) process.stdout.write(JSON.stringify(attack(Number(process.argv[2]))));
