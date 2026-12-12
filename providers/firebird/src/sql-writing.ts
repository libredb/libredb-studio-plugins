/**
 * Firebird's own SQL writing function, which its manifest names at `sqlWriting.inlineEdit.boundEdit` and the record's
 * function table serves: the inline edit's bound edit (`firebirdBoundEdit`). Studio calls it on its server only.
 *
 * An edit of a TIMESTAMP WITH TIME ZONE or a TIME WITH TIME ZONE column is never bound: it is written as a CAST of the
 * text's literal, which the server reads the zone from. Every other edit binds its text unchanged. The CAST was written
 * because node-firebird before 2.22.0 stored a value bound to such a parameter as the wall time of the machine the
 * driver runs on, labelled UTC (node-firebird#451). MEASURED 2026-12-12 with 2.27.0 against Firebird 5.0.4, a text
 * bound to such a column stores what the CAST stores, so the CAST stays as the server's own reading of the literal,
 * whatever a driver does with a bound value; retiring it would change the manifest's `boundEdit`.
 */
import type { BoundEditFunction } from "@libredb/provider-sdk/calls";
import { literalStandard } from "@libredb/provider-sdk/sql";

/** The zoned types, matched in any case and spacing, each answered in Firebird's own spelling. */
const ZONED_TYPES: readonly (readonly [RegExp, string])[] = [
  [/^TIMESTAMP\s+WITH\s+TIME\s+ZONE$/i, "TIMESTAMP WITH TIME ZONE"],
  [/^TIME\s+WITH\s+TIME\s+ZONE$/i, "TIME WITH TIME ZONE"],
];

/** The SET right-hand side of an edit: a CAST of the text's literal for a zoned column, and null for any other. */
export const firebirdBoundEdit: BoundEditFunction = (text, declared) => {
  if (declared === null) return null;
  const zoned = ZONED_TYPES.find(([pattern]) => pattern.test(declared.trim()));
  return zoned === undefined ? null : `CAST(${literalStandard(text)} AS ${zoned[1]})`;
};
