/**
 * The one question of an open, of the health and of Test Connection: a search for a study that does not exist. It shows
 * that an archive answers there and takes the sign-in, and reads no study where the archive holds to its filter.
 */
import type { Send } from "./client";
import { DicomwebError, notDicomweb } from "./errors";
import { queryOf } from "./routes";

/** A UID of the form anyone may make (`2.25` and a number), with the number nobody is given. */
const NOBODY = "2.25.0";
const QUERY = queryOf([
  ["StudyInstanceUID", NOBODY],
  ["limit", "1"],
]);

export interface Opened {
  /** Whether the archive answered a study all the same. */
  readonly passesOver: boolean;
}

/** Whether an answer with `status` is an archive's own word on a request, and no other service's at that address. */
const isArchives = (status: number): boolean => status === 401 || status === 403 || status === 429 || status >= 500;

export async function askTrial(send: Send): Promise<Opened> {
  try {
    const { rows } = await send({ route: "studies", query: QUERY });
    return { passesOver: rows.length > 0 };
  } catch (error) {
    const status = error instanceof DicomwebError ? error.answered?.status : undefined;
    throw status === undefined || isArchives(status) ? error : notDicomweb();
  }
}
