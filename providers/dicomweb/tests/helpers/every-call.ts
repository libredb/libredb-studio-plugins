/**
 * Every call Studio makes of a session, in one order: the live check captures a real archive's answers to them, and a
 * test makes them again over those answers. The studies are those of tests/live/seed.ts.
 */
import { callContext, type openContext, refusalOf, rowsOf, served } from "./served";

const STUDY = "/studies/2.25.7000.1";
const SEARCHES = {
  named: "GET /studies?PatientName=Testa^B*",
  accented: "/studies?PatientName=Müller*&StudyDate=20260301-20260331",
  reports: "/series?Modality=SR",
  several: "/studies?StudyInstanceUID=2.25.7000.1,2.25.7000.4",
  series: `${STUDY}/series`,
  instances: `${STUDY}/series/2.25.7000.1.1/instances?includefield=ReferencedImageSequence,00091001`,
  metadata: `${STUDY}/series/2.25.7000.1.1/instances/2.25.7000.1.1.1/metadata`,
  nobody: "/studies?PatientID=NOBODY",
} as const;
type Name = keyof typeof SEARCHES;
type Rows = readonly Readonly<Record<string, unknown>>[];

const LONG = "/studies?PatientID=MR-*";

/** What each call answered. */
export async function everyCall(opening: ReturnType<typeof openContext>) {
  const record = served();
  const { handle } = await record.open(opening);
  const execute = (statement: string, limit = 501, offset = 0) =>
    record.console.execute(handle, { statement, page: { limit, offset } }, callContext());
  const check = await record.testConnection?.check?.(handle, callContext());
  const { description } = await record.health(handle, callContext());
  const rows: Partial<Record<Name, Rows>> = {};
  for (const [name, statement] of Object.entries(SEARCHES)) {
    // oxlint-disable-next-line no-await-in-loop -- one call after another, in the order of the capture.
    rows[name as Name] = await rowsOf(await execute(statement));
  }
  // A page shows two rows and asks for one more, and the next one goes on from there.
  const pages = [await rowsOf(await execute(LONG, 3)), await rowsOf(await execute(LONG, 3, 2))];
  const { message: refused } = await refusalOf(execute("/studies/2.25.7000.1.9999/metadata"));
  await record.close(handle, callContext());
  return { description, cautions: check?.cautions ?? [], rows, pages, refused };
}
