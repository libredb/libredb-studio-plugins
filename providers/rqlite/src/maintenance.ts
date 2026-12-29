/**
 * The two maintenance operations of the manifest, each one statement that passes the gate of the editor: `REINDEX`, a
 * write, and SQLite's check of the database, a read.
 */
import type { CallContext, MaintenanceRunAnswer, MaintenanceRunRequest } from "@libredb/provider-sdk/calls";
import { identifierDoubleQuoted } from "@libredb/provider-sdk/sql";
import { rowsOf, textOf } from "./answer";
import { notRqlite } from "./errors";
import { type RunSession, runOne } from "./execute";

/** The most of the check's findings that are told. */
const MAX_FINDINGS = 20;

export async function runMaintenance(
  session: RunSession,
  { operation, target }: MaintenanceRunRequest,
  ctx: CallContext,
): Promise<Omit<MaintenanceRunAnswer, "executionTime">> {
  if (operation === "check") {
    const { outcome } = await runOne(session, `PRAGMA integrity_check(${MAX_FINDINGS})`, ctx);
    // A database with a fault answers it in rows, not as an error.
    const findings = rowsOf(outcome, ["integrity_check"]).flatMap(({ integrity_check: found }) => textOf(found) ?? []);
    if (findings.length === 0) throw notRqlite();
    return { success: findings.length === 1 && findings[0] === "ok", message: findings.join("\n") };
  }
  if (operation !== "reindex") throw new TypeError(`no operation of the manifest: ${operation}`);
  const { late } = await runOne(session, target ? `REINDEX main.${identifierDoubleQuoted(target)}` : "REINDEX", ctx);
  return { success: true, message: late ?? "The indexes were built again." };
}
