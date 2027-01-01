/** Every bound of the package, each number once. */

const MIB = 1_048_576;

export const BOUNDS = Object.freeze({
  /** One message of a server, which is refused by its header before its bytes are waited for. */
  messageBytes: 16 * MIB,
  /** The values of one entry, and its attributes. */
  entryValues: 200_000,
  /** What one call reads, and the rows one page of a result has. */
  callBytes: 32 * MIB,
  /** What the entries of one answer take in memory, which is more than their bytes where they hold many short values. */
  answerWeight: 128 * MIB,
  callRows: 100_000,
  columns: 1_000,
  /** The columns of all classes that are described at once. */
  describedColumns: 200_000,
  cellBytes: 256 * 1_024,
  levelEntries: 10_000,
  levelBytes: 16 * MIB,
  /** How long the newest level and the schema are kept in the session. */
  levelKeptMs: 60_000,
  schemaKeptMs: 5 * 60_000,
  /** The results that can be continued, each with a connection of its own. */
  heldResults: 4,
  heldBytes: 32 * MIB,
  heldMs: 10 * 60_000,
  /** How long the one connection nobody uses is kept. */
  idleMs: 60_000,
  /** One value of an entry's source. */
  sourceValueBytes: 256 * 1_024,
  commandBytes: 65_536,
  /** The written form of a distinguished name. */
  nameCharacters: 65_536,
  /** How long a refused password is not sent to its server again at first and at most, and how many of them are known. */
  refusedMs: 10 * 60_000,
  refusedMostMs: 24 * 60 * 60_000,
  refusedSignIns: 1_000,
  filterDepth: 64,
  filterItems: 1_000,
  requestMs: 60_000,
  openMs: 10_000,
  /** The characters of a server's own text that are shown. */
  serverTextCharacters: 2_000,
  /** The entries of one page of a search: with every attribute, with named ones, and of a level. */
  wideEntries: 100,
  narrowEntries: 500,
  levelPageEntries: 1_000,
  /** The pages without an entry that are followed one after the other. */
  emptyPages: 100,
});
