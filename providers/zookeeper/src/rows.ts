/** The columns of each command, and the row its answer becomes. */
import type { CommandName } from "./command";
import type { Row } from "./pages";
import type { Stat } from "./records";
import { hexOf, ownerOf, type Shown, timeOf } from "./values";

const list = (...names: string[]): readonly string[] => Object.freeze(names);

export const STAT_COLUMNS = list(
  "path",
  "czxid",
  "mzxid",
  "pzxid",
  "ctime",
  "mtime",
  "version",
  "cversion",
  "aversion",
  "ephemeralOwner",
  "dataLength",
  "numChildren",
);
export const ACCESS_COLUMNS = list("scheme", "id", "permissions");
export const LEVEL_COLUMNS = list(
  "name",
  "numChildren",
  "dataLength",
  "version",
  "mtime",
  "ctime",
  "ephemeralOwner",
  "access",
);
export const LEVEL_DATA_COLUMNS = list(...LEVEL_COLUMNS, "value", "encoding");

/** The columns of every command but `ls`, whose columns follow its flag. */
export const COLUMNS: Readonly<Record<Exclude<CommandName, "ls">, readonly string[]>> = Object.freeze({
  get: list("path", "value", "encoding", "dataLength", "version", "numChildren", "mtime", "ctime", "ephemeralOwner"),
  stat: STAT_COLUMNS,
  getAcl: ACCESS_COLUMNS,
  getAllChildrenNumber: list("path", "descendants"),
  whoami: list("scheme", "id"),
  create: list("path", "czxid", "version"),
  set: list("path", "mzxid", "version", "dataLength"),
  delete: list("path", "deleted"),
  setAcl: list("path", "aversion"),
});

export const statRow = (path: string, stat: Stat): Row => [
  path,
  hexOf(stat.czxid),
  hexOf(stat.mzxid),
  hexOf(stat.pzxid),
  timeOf(stat.ctime),
  timeOf(stat.mtime),
  stat.version,
  stat.cversion,
  stat.aversion,
  ownerOf(stat.ephemeralOwner),
  stat.dataLength,
  stat.numChildren,
];

export const dataRow = (path: string, { value, encoding }: Shown, stat: Stat): Row => [
  path,
  value,
  encoding,
  stat.dataLength,
  stat.version,
  stat.numChildren,
  timeOf(stat.mtime),
  timeOf(stat.ctime),
  ownerOf(stat.ephemeralOwner),
];

/** The row of a child, whose `stat` is undefined where this sign-in may not read it. */
export const childRow = (name: string, stat: Stat | undefined, readable: boolean): Row => [
  name,
  ...(stat === undefined
    ? [null, null, null, null, null, null]
    : [
        stat.numChildren,
        stat.dataLength,
        stat.version,
        timeOf(stat.mtime),
        timeOf(stat.ctime),
        ownerOf(stat.ephemeralOwner),
      ]),
  readable ? null : NO_READ,
];

/** What stands in the place of the figures of a child this sign-in may not read. */
export const NO_READ = "no READ";
