/** The queries Studio writes for a stream of the tree, and the package's function table. */
import { refusedBeforeSend } from "./errors";

/** The hours the queries below look back, and the overview with them. */
export const RECENT_HOURS = 24;

const STREAM_ID = /^[0-9a-f]{24}$/;
const NOT_A_STREAM = "An object of Graylog is a stream, by its id of 24 signs. Nothing was sent.";

export const isStreamId = (value: unknown): value is string => typeof value === "string" && STREAM_ID.test(value);

/** The id a path of the tree holds. */
export function streamOf(path: readonly string[]): string {
  const [id, ...rest] = path;
  if (!isStreamId(id) || rest.length > 0) throw refusedBeforeSend(NOT_A_STREAM);
  return id;
}

export const graylogTable = (path: readonly string[]): string =>
  `# since=${RECENT_HOURS}h streams=${streamOf(path)}\n*`;

/** The limit shows where one goes. */
export const graylogSelect = (path: readonly string[]): string =>
  `# since=${RECENT_HOURS}h limit=500 streams=${streamOf(path)}\n*`;

/** The package's function table, by engine id and by the name the manifest states. */
export const GRAYLOG_FUNCTIONS = Object.freeze({
  graylog: Object.freeze({ graylogTable, graylogSelect }),
});
