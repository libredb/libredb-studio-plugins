/** What an open asks: the server's version, which says that it is Manticore and that the sign-in is taken. */
import { asked } from "./asked";
import type { Send } from "./client";
import { ManticoreError, notManticore } from "./errors";

export const VERSION = "SELECT VERSION()";
/** The version, and the start of the commit it was built from, which no other server writes behind it. */
const FORM = /^(\d{1,4}\.\d{1,4}\.\d{1,4}) [0-9a-f]{7,40}@/;
const NO_RIGHT = "This user is known, and has no right to read. The right it needs is given with GRANT.";

export async function readVersion(send: Send): Promise<string> {
  try {
    const { rows } = await asked(send, VERSION, 1);
    const [cell] = rows[0] ?? [];
    const version = typeof cell === "string" ? FORM.exec(cell)?.[1] : undefined;
    if (rows.length !== 1 || version === undefined) throw notManticore();
    return version;
  } catch (error) {
    if (!(error instanceof ManticoreError) || error.kind !== "permission") throw error;
    throw new ManticoreError("permission", NO_RIGHT, error.facts);
  }
}
