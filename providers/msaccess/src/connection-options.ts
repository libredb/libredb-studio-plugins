/**
 * The two fields of a connection as the package uses them. The file is the one Studio admitted, never the path of the
 * connection's own field.
 */
import type { OpenContext } from "@libredb/provider-sdk/calls";
import { configError } from "./errors";

export interface ConnectionOptions {
  readonly path: string;
  readonly password: string | undefined;
}

const NO_FILE = "Studio admitted no file for this connection.";
const IN_MEMORY =
  "A Microsoft Access connection opens a file. Put the path of an .accdb or .mdb file under Database file path.";
const PASSWORD_LENGTH = 255;
const PASSWORD_FORM = `Database password is a text of at most ${PASSWORD_LENGTH} characters.`;

export function readConnectionOptions({
  admittedFile,
  connection,
}: Pick<OpenContext, "admittedFile" | "connection">): ConnectionOptions {
  if (connection.database === ":memory:" || admittedFile === ":memory:") throw configError(IN_MEMORY);
  if (admittedFile === undefined || admittedFile === "") throw configError(NO_FILE);
  const { password } = connection;
  if (password === undefined || password === "") return { path: admittedFile, password: undefined };
  if (typeof password !== "string" || password.length > PASSWORD_LENGTH) throw configError(PASSWORD_FORM);
  return { path: admittedFile, password };
}
