/**
 * What the package asks of the file before a reader gets it. The check of the path and the open are the package's own
 * copies of two checks Studio's embedded engines share (the LibreDB package's files.ts holds the same), since a package
 * imports nothing from Studio; their refusals leave the path out here, since a path is the operator's own.
 *
 * - A path that is no regular file is refused before it is opened: opening a FIFO for reading waits for a writer that
 *   never comes, and the open is synchronous, so it would stop Studio's process. A missing file is refused as well, and
 *   never created.
 * - The open asks the descriptor it opened, not the path, so a FIFO put at the path since the check is refused too.
 */
import { closeSync, constants, fstatSync, openSync, readSync, type Stats, statSync } from "node:fs";
import { connectionError, MsaccessError } from "./errors";

/** What the check reads of a `stat` answer. */
type FileKind = Pick<Stats, "isFile" | "isDirectory" | "isFIFO" | "isSocket" | "isCharacterDevice" | "isBlockDevice">;

/** How a kind that is not a regular file is named in the refusal, in the order they are asked. */
const KIND_NAMES: ReadonlyArray<readonly [Exclude<keyof FileKind, "isFile">, string]> = [
  ["isDirectory", "a directory"],
  ["isFIFO", "a named pipe (FIFO)"],
  ["isSocket", "a socket"],
  ["isCharacterDevice", "a character device"],
  ["isBlockDevice", "a block device"],
];

function refuseUnlessRegular(kind: FileKind): void {
  if (kind.isFile()) return;
  const name = KIND_NAMES.find(([is]) => kind[is]())?.[1] ?? "a special file";
  throw connectionError(`The path is ${name}, not a regular file.`);
}

const NO_FILE = "There is no file at this path on the Studio server.";
const NO_RIGHT = "Studio may not read this file. Give its user the right to read it.";

/**
 * ENOTDIR is a path below a file. Node's `throwIfNoEntry: false` answers it as no entry while Bun raises it, so the
 * codes are named here and read the same on both.
 */
const SENTENCES: ReadonlyMap<string, string> = new Map([
  ["ENOENT", NO_FILE],
  ["ENOTDIR", NO_FILE],
  ["EACCES", NO_RIGHT],
  ["EPERM", NO_RIGHT],
]);

/** A failure of the file system in the package's words, since the system's own hold the path. */
function told(error: unknown): unknown {
  if (error instanceof MsaccessError) return error;
  const code = (error as NodeJS.ErrnoException).code ?? "no code";
  return connectionError(SENTENCES.get(code) ?? `The file could not be read (${code}).`);
}

/**
 * Read-only, and O_NONBLOCK so that opening a FIFO returns at once instead of waiting for a writer. Windows defines no
 * O_NONBLOCK and has no FIFO in its file system, and OR-ing its `undefined` adds nothing.
 */
const READ_WITHOUT_WAITING = constants.O_RDONLY | constants.O_NONBLOCK;

/** A read-only descriptor on the regular file at `filePath`. */
export function openRegularFileForReading(filePath: string): number {
  try {
    refuseUnlessRegular(statSync(filePath));
    const fd = openSync(filePath, READ_WITHOUT_WAITING);
    try {
      refuseUnlessRegular(fstatSync(fd));
    } catch (error) {
      closeSync(fd);
      throw error;
    }
    return fd;
  } catch (error) {
    throw told(error);
  }
}

/** The version of the file format by byte 0x14 of the file. */
const VERSIONS: readonly string[] = [
  "Access 97 (Jet 3)",
  "Access 2000 to 2003 (Jet 4)",
  "Access 2007 (ACE 12)",
  "Access 2010 (ACE 14)",
  "Access 2013 (ACE 15)",
  "Access 2016 (ACE 16)",
  "Access 2019 (ACE 17)",
];
const VERSION_AT = 0x14;
const NAMES: readonly string[] = ["Standard Jet DB", "Standard ACE DB"];
const NAME_AT = 4;

const NOT_ACCESS = "This is no Microsoft Access file: it does not begin as an .mdb or .accdb file does.";
const NOT_KNOWN = "This file was written by a version of Access this package does not know.";

export interface AccessFile {
  readonly fd: number;
  readonly version: string;
  readonly bytes: number;
}

/** The first bytes of the file, fewer where the file is shorter. */
function headOf(fd: number): Buffer {
  const head = Buffer.alloc(VERSION_AT + 1);
  let at = 0;
  while (at < head.length) {
    const read = readSync(fd, head, at, head.length - at, at);
    if (read === 0) break;
    at += read;
  }
  return head.subarray(0, at);
}

function versionOf(head: Buffer): string {
  const name = head.toString("latin1", NAME_AT, NAME_AT + 15);
  const byte = head[VERSION_AT];
  if (byte === undefined || !NAMES.includes(name)) throw connectionError(NOT_ACCESS);
  const version = VERSIONS[byte];
  if (version === undefined) throw connectionError(NOT_KNOWN);
  return version;
}

/** Opens the file and does `work` with it. The descriptor is closed at the end of `work`, whatever its end. */
export function withAccessFile<T>(filePath: string, work: (file: AccessFile) => T): T {
  const fd = openRegularFileForReading(filePath);
  try {
    let file: AccessFile;
    try {
      file = { fd, version: versionOf(headOf(fd)), bytes: fstatSync(fd).size };
    } catch (error) {
      throw told(error);
    }
    return work(file);
  } finally {
    closeSync(fd);
  }
}

export const ACCESS_97: string = VERSIONS[0]!;
