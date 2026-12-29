/** What a user names a SQL warehouse by: its id, or the HTTP path its Connection details show. */
import { configError } from "./errors";

const ID = /^[0-9a-f]{16}$/i;
const PATH = /^\/?sql\/1\.0\/(?:warehouses|endpoints)\/([0-9a-f]{16})(?:\?o=(\d{1,20}))?$/i;
const OF_A_CLUSTER = /^\/?sql\/protocolv1\//i;

const MISSING =
  "Enter Warehouse ID or HTTP path: it stands under Connection details of the SQL warehouse. Nothing was sent.";
const CLUSTER = "This is the HTTP path of a cluster. The package runs statements on a SQL warehouse. Nothing was sent.";
const FORM =
  "Warehouse must be the ID of a SQL warehouse, 16 digits and letters from a to f, or its HTTP path such as /sql/1.0/warehouses/<id>. Nothing was sent.";

export interface Warehouse {
  readonly id: string;
  /** The workspace's number, where the path names it. */
  readonly workspaceId?: string;
}

export function readWarehouse(typed: string): Warehouse {
  const text = typed.trim();
  if (text === "") throw configError(MISSING);
  if (OF_A_CLUSTER.test(text)) throw configError(CLUSTER);
  const [, inPath, workspaceId] = PATH.exec(text) ?? [];
  const id = inPath ?? (ID.test(text) ? text : undefined);
  if (id === undefined) throw configError(FORM);
  return { id: id.toLowerCase(), ...(workspaceId === undefined ? {} : { workspaceId }) };
}
