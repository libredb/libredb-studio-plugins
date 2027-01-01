/**
 * Every call Studio makes of a session, in one order: the live check captures a real server's answers to them, and a
 * test makes them again over those answers. The records are those of tests/live/seed.ts, by their names there.
 */
import { callContext, type openContext, refusalOf, rowsOf, served } from "./served";

const SEARCHES = {
  patients: "GET Patient?_count=50",
  named: "Patient?name=Testa&_sort=birthdate",
  included: "Observation?_id=s1&_include=Observation:subject",
  counted: "Observation?status=final&_summary=count",
  record: "GET Patient/p1",
  numbered: "Observation/s1",
  history: "GET Patient/p2/_history",
  ofDeleted: "Patient/gone/_history",
} as const;
type Name = keyof typeof SEARCHES;
type Rows = readonly Readonly<Record<string, unknown>>[];

const LONG = "Observation?status=final";

/** What each call answered. `written` lets the capture put the server's own ids in the place of the names. */
export async function everyCall(opening: ReturnType<typeof openContext>, written = (text: string) => text) {
  const record = served();
  const { handle, serverVersion } = await record.open(opening);
  const execute = (statement: string, limit = 501, offset = 0) =>
    record.console.execute(handle, { statement: written(statement), page: { limit, offset } }, callContext());
  const source = { path: ["Patient"], kind: "resource" };
  const check = await record.testConnection?.check?.(handle, callContext());
  const { description } = await record.health(handle, callContext());
  const answer = await record.objects?.source?.(handle, source, callContext());
  const rows: Partial<Record<Name, Rows>> = {};
  for (const [name, statement] of Object.entries(SEARCHES)) {
    // oxlint-disable-next-line no-await-in-loop -- one call after another, in the order of the capture.
    rows[name as Name] = await rowsOf(await execute(statement));
  }
  const oldest = rows.history?.at(-1)?.versionId;
  const version = await rowsOf(await execute(`Patient/p2/_history/${String(oldest)}`));
  // A page shows two rows and asks for one more, and the next one goes on from there.
  const pages = [await rowsOf(await execute(LONG, 3)), await rowsOf(await execute(LONG, 3, 2))];
  const refused = [
    await refusalOf(execute("Patient/gone")),
    await refusalOf(execute("Patient/nobody")),
    await refusalOf(execute("Patient?birthdate=17.05.1961")),
  ].map(({ message }) => message);
  await record.close(handle, callContext());
  const parts = answer?.parts ?? [];
  return { serverVersion, description, cautions: check?.cautions ?? [], parts, rows, version, pages, refused };
}
