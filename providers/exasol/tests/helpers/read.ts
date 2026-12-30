/** The package's own reads over answers a test writes, with every statement kept. */
import type { Read, Row } from "../../src/reads";

export interface ScriptedRead {
  readonly read: Read;
  readonly asked: string[];
}

/** Answers each statement by the first of `answers` whose text it holds, and no row for any other. */
export function scripted(answers: Readonly<Record<string, readonly Row[] | Error>>): ScriptedRead {
  const asked: string[] = [];
  const read: Read = async (sql, most) => {
    asked.push(sql);
    const found = Object.entries(answers).find(([part]) => sql.includes(part))?.[1] ?? [];
    if (found instanceof Error) throw found;
    if (found.length > most) throw new Error(`the statement was asked for at most ${most} rows`);
    return found;
  };
  return { read, asked };
}
