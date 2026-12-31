/** How long the names of a spreadsheet are held. */
import { afterEach, expect, spyOn, test } from "bun:test";
import type { Client } from "../../src/client";
import { createSpreadsheets } from "../../src/spreadsheets";
import { SPREADSHEET_ID } from "../helpers/credentials";

const signal = new AbortController().signal;
const clocks = [spyOn(performance, "now"), spyOn(Date, "now")] as const;
const [running, wall] = clocks;
afterEach(() => clocks.forEach((clock) => clock.mockRestore()));

test("the names are held for 60 seconds, whatever the clock of the machine is set to", async () => {
  let asked = 0;
  const send = async () => {
    asked += 1;
    return { spreadsheetId: SPREADSHEET_ID, sheets: [] };
  };
  running.mockReturnValue(1_000);
  const spreadsheets = createSpreadsheets({ send } as unknown as Client);
  const first = await spreadsheets.get(signal);
  running.mockReturnValue(60_999);
  wall.mockReturnValue(Date.now() + 3_600_000);
  expect(await spreadsheets.get(signal)).toBe(first);
  running.mockReturnValue(61_000);
  wall.mockReturnValue(Date.now() - 7_200_000);
  expect(await spreadsheets.get(signal)).not.toBe(first);
  expect(asked).toBe(2);
});
