/**
 * The form of each answer: what is taken of it, by name, and nothing else. An answer of another form is none of Consul.
 * The settings of a service's proxy are among what is left out: they have a form of their own and may hold a secret.
 */
import { figureOf, isObject, type JsonObject, memberOf } from "./answer";
import { notConsul } from "./errors";

function text(value: unknown): string {
  if (typeof value !== "string") throw notConsul();
  return value;
}

/** A text the server may leave out. */
const textOr = (value: unknown): string => (typeof value === "string" ? value : "");

/** A list, which Consul writes as null where it is empty. */
function list(value: unknown): readonly unknown[] {
  if (value === null || value === undefined) return [];
  if (!Array.isArray(value)) throw notConsul();
  return value;
}

function object(value: unknown): JsonObject {
  if (!isObject(value)) throw notConsul();
  return value;
}

/** An object the server may leave out. */
const objectOr = (value: unknown): JsonObject | null => (isObject(value) ? value : null);

const texts = (value: unknown): readonly string[] => list(value).map(text);

export const versionIn = (body: unknown): string => text(memberOf(body, "HumanVersion"));

/** The address of the leader, empty where there is none. */
export const leaderIn = (body: unknown): string => text(body);

/** A list of texts: names of keys, datacenters or servers. */
export function textsIn(body: unknown): readonly string[] {
  if (!Array.isArray(body) || !body.every((each) => typeof each === "string")) throw notConsul();
  return body;
}

/** What a transaction says of one key. */
export interface KvEntry {
  readonly key: string;
  /** Base64, or null for no bytes. */
  readonly value: string | null;
  readonly flags: unknown;
  readonly lockIndex: unknown;
  readonly createIndex: unknown;
  /** 0 for a key that is not there. */
  readonly modifyIndex: unknown;
  readonly session: string;
}

export function entriesIn(body: unknown): readonly KvEntry[] {
  return list(memberOf(object(body), "Results")).map((result) => {
    const entry = object(memberOf(result, "KV"));
    const { Value: value = null, Flags: flags, ModifyIndex: modifyIndex } = entry;
    if ((value !== null && typeof value !== "string") || figureOf(flags) === undefined) throw notConsul();
    if (figureOf(modifyIndex) === undefined) throw notConsul();
    return {
      key: text(entry.Key),
      value,
      flags,
      lockIndex: entry.LockIndex,
      createIndex: entry.CreateIndex,
      modifyIndex,
      session: textOr(entry.Session),
    };
  });
}

/** Whether the key an entry is of was there. */
export const isThere = ({ modifyIndex }: KvEntry): boolean => figureOf(modifyIndex) !== 0;

/** The services by name, each with the tags of its instances. */
export function servicesIn(body: unknown): readonly (readonly [name: string, tags: readonly string[]])[] {
  return Object.entries(object(body)).map(([name, tags]) => [name, texts(tags)]);
}

export interface NodeFacts {
  readonly node: string;
  readonly id: string;
  readonly address: string;
  readonly datacenter: string;
  readonly taggedAddresses: JsonObject | null;
  readonly meta: JsonObject | null;
}

function nodeOf(value: unknown): NodeFacts {
  const node = object(value);
  return {
    node: text(node.Node),
    id: textOr(node.ID),
    address: textOr(node.Address),
    datacenter: textOr(node.Datacenter),
    taggedAddresses: objectOr(node.TaggedAddresses),
    meta: objectOr(node.Meta),
  };
}

export const nodesIn = (body: unknown): readonly NodeFacts[] => list(body).map(nodeOf);

export interface ServiceFacts {
  readonly id: string;
  readonly service: string;
  readonly kind: string;
  readonly address: string;
  readonly port: number | null;
  readonly tags: readonly string[];
  readonly meta: JsonObject | null;
  readonly weights: JsonObject | null;
}

function serviceOf(value: unknown): ServiceFacts {
  const service = object(value);
  return {
    id: textOr(service.ID),
    service: text(service.Service),
    kind: textOr(service.Kind),
    address: textOr(service.Address),
    port: figureOf(service.Port) ?? null,
    tags: texts(service.Tags),
    meta: objectOr(service.Meta),
    weights: objectOr(service.Weights),
  };
}

/** A node with its services, or undefined where there is none of the name. */
export function nodeServicesIn(
  body: unknown,
): { readonly node: NodeFacts; readonly services: readonly ServiceFacts[] } | undefined {
  if (body === null) return undefined;
  const { Node: node, Services: services } = object(body);
  return node === null || node === undefined
    ? undefined
    : { node: nodeOf(node), services: list(services).map(serviceOf) };
}

export interface CheckFacts {
  readonly node: string;
  readonly checkId: string;
  readonly name: string;
  readonly status: string;
  readonly service: string;
  readonly serviceId: string;
  readonly type: string;
  readonly output: string;
  readonly notes: string;
}

export function checksIn(body: unknown): readonly CheckFacts[] {
  return list(body).map((each) => {
    const check = object(each);
    return {
      node: textOr(check.Node),
      checkId: text(check.CheckID),
      name: textOr(check.Name),
      status: text(check.Status),
      service: textOr(check.ServiceName),
      serviceId: textOr(check.ServiceID),
      type: textOr(check.Type),
      output: textOr(check.Output),
      notes: textOr(check.Notes),
    };
  });
}

export interface Instance {
  readonly node: NodeFacts;
  readonly service: ServiceFacts;
  readonly checks: readonly CheckFacts[];
}

export const instancesIn = (body: unknown): readonly Instance[] =>
  list(body).map((each) => {
    const { Node: node, Service: service, Checks: checks } = object(each);
    return { node: nodeOf(node), service: serviceOf(service), checks: checksIn(checks) };
  });

export interface Usage {
  /** The datacenter the figures are of, which is the agent's own whatever was asked for. */
  readonly datacenter: string;
  readonly nodes: number | undefined;
  readonly instances: number | undefined;
}

export function usageIn(body: unknown): Usage | undefined {
  const [first, ...rest] = Object.entries(object(memberOf(body, "Usage")));
  if (first === undefined || rest.length > 0) return undefined;
  const [datacenter, usage] = first;
  return {
    datacenter,
    nodes: figureOf(memberOf(usage, "Nodes")),
    instances: figureOf(memberOf(usage, "ServiceInstances")),
  };
}

export interface ServersState {
  readonly healthy: boolean;
  readonly mayFail: number | undefined;
}

export function serversStateIn(body: unknown): ServersState {
  const healthy = memberOf(object(body), "Healthy");
  if (typeof healthy !== "boolean") throw notConsul();
  return { healthy, mayFail: figureOf(memberOf(body, "FailureTolerance")) };
}
