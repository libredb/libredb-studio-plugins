/**
 * Health and the overview: what the API states of a spreadsheet, and how many reads this session sent. No name, no
 * address and no title stands in either.
 */
import type { DatabaseOverview, HealthInfo, OverviewMetric } from "@libredb/provider-sdk/calls";
import type { Client, Send } from "./client";
import type { Spreadsheet } from "./metadata";

export const VERSION = "Google Sheets API v4";
/** How long an answer of Google's stands for a check: Studio checks every 60 seconds, and each read is counted. */
const HEARD_MS = 50_000;
/** The most cells a spreadsheet may have. */
const MAX_GRID_CELLS = 20_000_000;

const NOT_ASKED = "Google answered a read of this session within the last minute, so none was spent on this check.";
const ANSWERED = "Google answered, and the spreadsheet can be read.";

export async function readHealth(client: Pick<Client, "sinceHeard">, send: Send): Promise<HealthInfo> {
  const heard = client.sinceHeard();
  const facts = { databaseSize: "N/A", cacheHitRatio: "N/A", slowQueries: [], activeSessions: [] };
  if (heard !== undefined && heard < HEARD_MS) return { ...facts, description: `${VERSION}. ${NOT_ASKED}` };
  const started = performance.now();
  await send({ operation: "alive" });
  return {
    ...facts,
    description: `${VERSION}. ${ANSWERED}`,
    roundTripMs: Math.round(performance.now() - started),
  };
}

export function overviewOf(spreadsheet: Spreadsheet, client: Pick<Client, "readsOfTheMinute">): DatabaseOverview {
  const { found, hiddenSheets, unreadSheets, gridCells, locale, timeZone } = spreadsheet;
  const metrics: OverviewMetric[] = [
    { id: "sheets", label: "Sheets", value: found.sheet },
    { id: "hidden-sheets", label: "Hidden sheets", value: hiddenSheets },
    { id: "tables", label: "Tables", value: found.table },
    { id: "named-ranges", label: "Named ranges", value: found.range },
    { id: "unread-sheets", label: "Sheets not read", value: unreadSheets, detail: "Charts and connected data" },
    {
      id: "cells",
      label: "Cells of all grids",
      value: gridCells,
      detail: `Of ${MAX_GRID_CELLS.toLocaleString("en-US")} a spreadsheet may have`,
    },
    ...(locale === undefined ? [] : [{ id: "locale", label: "Locale", value: locale }]),
    ...(timeZone === undefined ? [] : [{ id: "time-zone", label: "Time zone", value: timeZone }]),
    {
      id: "reads",
      label: "Reads in the last minute",
      value: client.readsOfTheMinute(),
      detail: "Of this session; all connections with the same key share 60",
    },
  ];
  return {
    version: VERSION,
    uptime: "N/A",
    maxConnections: 0,
    databaseSize: "N/A",
    tableCount: found.sheet + found.table,
    indexCount: 0,
    metrics,
  };
}
