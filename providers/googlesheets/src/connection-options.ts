/**
 * The connection's two fields as the client uses them. Whatever a connection is refused for by its form is refused
 * here, before a transport exists, and no refusal repeats a field.
 */
import type { ConnectionFieldValues } from "@libredb/provider-sdk/calls";
import { readKeyFile, type ServiceAccountKey } from "./google-credentials";
import { readSpreadsheetId } from "./spreadsheet-address";

export interface ConnectionOptions {
  readonly spreadsheetId: string;
  readonly key: ServiceAccountKey;
}

const text = (value: unknown): string => (typeof value === "string" ? value : "");

export function readConnectionOptions({ database, password }: ConnectionFieldValues): ConnectionOptions {
  return { spreadsheetId: readSpreadsheetId(text(database)), key: readKeyFile(text(password)) };
}
