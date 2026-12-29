/** The columns of each command, and the row its answer becomes. */
import type { CheckFacts, Instance, KvEntry, NodeFacts } from "./answers";
import type { Row } from "./pages";
import { numberCell, type Shown, textCell } from "./values";

const list = (...names: string[]): readonly string[] => Object.freeze(names);

export const VALUE_COLUMNS = list(
  "key",
  "value",
  "encoding",
  "flags",
  "createIndex",
  "modifyIndex",
  "lockIndex",
  "session",
);
export const NAME_COLUMNS = list("key");
export const PUT_COLUMNS = list("key", "created", "flags", "modifyIndex");
export const DELETE_COLUMNS = list("key", "deleted");
export const DELETE_TREE_COLUMNS = list("prefix", "status");
export const DATACENTER_COLUMNS = list("datacenter");
export const NODE_COLUMNS = list("node", "address", "datacenter", "id", "taggedAddresses", "meta");
export const SERVICE_COLUMNS = list("service", "tags");
/** The columns of a service's instances, each with its type and whether it can be empty, as the tree shows them. */
export const INSTANCE_TYPES = Object.freeze({
  service: "text",
  id: "text",
  node: "text",
  address: "text",
  port: "integer",
  status: "text",
  passing: "integer",
  warning: "integer",
  critical: "integer",
  tags: "json",
  meta: "json",
  kind: "text",
  nodeAddress: "text",
});
export const INSTANCE_COLUMNS = list(...Object.keys(INSTANCE_TYPES));
export const CHECK_COLUMNS = list(
  "node",
  "checkId",
  "name",
  "status",
  "service",
  "serviceId",
  "type",
  "output",
  "notes",
);

export const valueRow = (entry: KvEntry, { value, encoding }: Shown): Row => [
  entry.key,
  value,
  encoding,
  numberCell(entry.flags),
  numberCell(entry.createIndex),
  numberCell(entry.modifyIndex),
  numberCell(entry.lockIndex),
  textCell(entry.session),
];

/** The row of a key whose value cannot be shown. */
export const unreadRow = (key: string): Row => [key, null, "not readable", null, null, null, null, null];

export const nodeRow = ({ node, address, datacenter, id, taggedAddresses, meta }: NodeFacts): Row => [
  node,
  textCell(address),
  textCell(datacenter),
  textCell(id),
  taggedAddresses,
  meta,
];

export const checkRow = (check: CheckFacts): Row => [
  textCell(check.node),
  check.checkId,
  textCell(check.name),
  check.status,
  textCell(check.service),
  textCell(check.serviceId),
  textCell(check.type),
  textCell(check.output),
  textCell(check.notes),
];

/** The states of a check from the worst one, as Consul weighs an instance by them. */
const STATES = ["critical", "warning", "passing"] as const;

export function instanceRow({ node, service, checks }: Instance): Row {
  const count = (state: string): number => checks.filter(({ status }) => status === state).length;
  return [
    service.service,
    textCell(service.id),
    node.node,
    textCell(service.address === "" ? node.address : service.address),
    service.port,
    STATES.find((state) => count(state) > 0) ?? "passing",
    count("passing"),
    count("warning"),
    count("critical"),
    service.tags,
    service.meta,
    textCell(service.kind),
    textCell(node.address),
  ];
}
