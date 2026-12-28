/** The package's bounds and defaults, each stated once. */

/** IANA's registered gNMI port. */
export const GNMI_DEFAULT_PORT = 9339;

const MIB = 1024 * 1024;

/** The largest message the channel receives, and the most bytes one Subscribe answer may bring in all. */
export const RECEIVE_CAP_BYTES = 16 * MIB;

/** The most updates one read keeps: an answer of one update per leaf costs far more memory than its bytes say. */
export const MAX_UPDATES = 50_000;

/**
 * The most parts one answer may cost: its fields and messages, the values inside its JSON, and what its prefix adds to
 * every update under it. In the captured answers an update costs 14 to 24 parts.
 */
export const MAX_PARTS = 1_000_000;

/** A prefix costs a part for each element and key, and one more for this many characters of them. */
export const PART_CHARACTERS = 64;

/** How deep a JSON value may nest before it is refused rather than parsed. */
export const MAX_JSON_DEPTH = 64;

/** The rows a request answers when it names no limit, and the most it may name. */
export const DEFAULT_ROWS = 1_000;
export const MAX_ROWS = 10_000;

/** The most columns a table has, so rows times columns stays bounded where every entry names its members anew. */
export const MAX_COLUMNS = 500;

/** The most characters one cell holds before it is cut. */
export const MAX_CELL_CHARACTERS = 65_536;

/** The most characters of a source's text: indentation makes a nested value many times longer than its answer was. */
export const MAX_SOURCE_CHARACTERS = 16 * MIB;

/** The most characters of a read request, and the most paths it names. */
export const MAX_REQUEST_CHARACTERS = 65_536;
export const MAX_REQUEST_PATHS = 16;

/** The most characters of the version a target states. */
export const MAX_VERSION = 128;

/** The most characters of a target's own error text a sentence quotes. */
export const MAX_SERVER_TEXT = 500;

/** The longest wait of one step, in milliseconds, inside what the call has left. */
export const OPEN_STEP_MS = 10_000;
export const HEALTH_MS = 5_000;
export const READ_MS = 30_000;

/** The Server Name Indication an address-literal target is dialled with: a name may not be an address there. */
export const IP_SERVER_NAME = "gnmi.invalid";

/** `16 MiB`, as every sentence names the byte bound. */
export const RECEIVE_CAP_TEXT = `${RECEIVE_CAP_BYTES / MIB} MiB`;
const MAX_UPDATES_TEXT = "50,000 updates";
export const MAX_PARTS_TEXT = "1,000,000 fields and values";
export const MAX_SOURCE_TEXT = `${MAX_SOURCE_CHARACTERS / MIB} MiB of characters`;

/** The bounds that cut an answer and keep what came before, each with the number it stands for and its words. */
export const CUTS = {
  bytes: { limit: RECEIVE_CAP_BYTES, text: RECEIVE_CAP_TEXT },
  updates: { limit: MAX_UPDATES, text: MAX_UPDATES_TEXT },
  parts: { limit: MAX_PARTS, text: MAX_PARTS_TEXT },
} as const;
