/**
 * The nodes of a scripted server, answered as a server of ZooKeeper answers each request (measured on 3.8.8, 3.9.7 and
 * 3.10.0): the codes, the figures of a node, and which right each request needs. It reads and writes the records with
 * code of its own, so that a mistake of the package is not made twice.
 */

/** The bytes of a record, member by member. */
export class Wire {
  readonly #parts: Buffer[] = [];

  int(value: number): this {
    const bytes = Buffer.alloc(4);
    bytes.writeInt32BE(value);
    this.#parts.push(bytes);
    return this;
  }

  long(value: number | bigint): this {
    const bytes = Buffer.alloc(8);
    bytes.writeBigInt64BE(BigInt(value));
    this.#parts.push(bytes);
    return this;
  }

  raw(value: Buffer): this {
    this.#parts.push(value);
    return this;
  }

  buffer(value: Buffer | null): this {
    return value === null ? this.int(-1) : this.int(value.length).raw(value);
  }

  string(value: string): this {
    return this.buffer(Buffer.from(value));
  }

  done(): Buffer {
    return Buffer.concat(this.#parts);
  }

  /** The record as a frame. */
  frame(): Buffer {
    const body = this.done();
    return new Wire().int(body.length).raw(body).done();
  }
}

export type Entry = readonly [permissions: number, scheme: string, id: string];

interface Node {
  data: Buffer | null;
  access: readonly Entry[];
  czxid: number;
  mzxid: number;
  pzxid: number;
  ctime: number;
  mtime: number;
  version: number;
  cversion: number;
  aversion: number;
  owner: bigint;
  made: number;
}

export interface Planted {
  readonly data?: string | Buffer | null;
  readonly access?: readonly Entry[];
  readonly owner?: bigint;
  readonly ctime?: number;
  readonly mtime?: number;
}

export const NAMES: Readonly<Record<number, string>> = {
  100: "auth",
  102: "sasl",
  11: "ping",
  [-11]: "close",
  3: "exists",
  4: "getData",
  6: "getAcl",
  12: "getChildren",
  104: "count",
  107: "whoami",
  15: "create",
  19: "createContainer",
  21: "createTtl",
  5: "setData",
  7: "setAcl",
  2: "delete",
};

export const OPEN: readonly Entry[] = [[31, "world", "anyone"]];
const TIME = 1_798_000_000_123;

/** What a request says behind its number and its type. */
export interface Asked {
  readonly name: string;
  readonly path: string;
  readonly data?: Buffer | null;
  readonly access?: readonly Entry[];
  readonly version?: number;
  readonly flags?: number;
  readonly ttl?: bigint;
}

export function readAsked(type: number, record: Buffer): Asked {
  let at = 0;
  const int = (): number => record.readInt32BE((at += 4) - 4);
  const buffer = (): Buffer | null => {
    const length = int();
    return length === -1 ? null : record.subarray(at, (at += length));
  };
  const string = (): string => String(buffer());
  const access = (): Entry[] => Array.from({ length: int() }, () => [int(), string(), string()] as const);
  const name = NAMES[type] ?? `type ${type}`;
  if (name === "auth") {
    int();
    return { name, path: string(), data: buffer() };
  }
  if (name === "sasl") return { name, path: "", data: buffer() };
  if (name === "ping" || name === "close" || name === "whoami") return { name, path: "" };
  const path = string();
  switch (name) {
    case "create":
    case "createContainer":
    case "createTtl": {
      const made = { name, path, data: buffer(), access: access(), flags: int() };
      return name === "createTtl" ? { ...made, ttl: record.readBigInt64BE(at) } : made;
    }
    case "setData":
      return { name, path, data: buffer(), version: int() };
    case "setAcl":
      return { name, path, access: access(), version: int() };
    case "delete":
      return { name, path, version: int() };
    default:
      return { name, path };
  }
}

const RIGHTS = { read: 1, write: 2, create: 4, delete: 8, admin: 16 } as const;
const parentOf = (path: string): string => path.slice(0, path.lastIndexOf("/")) || "/";

export class Nodes {
  readonly nodes = new Map<string, Node>();
  /** What this connection is, beside everybody. */
  identities: readonly (readonly [scheme: string, id: string])[] = [["ip", "127.0.0.1"]];
  #zxid = 0;
  /** The names below each parent, and the state of `nodes` they were read from. */
  #levels: { readonly at: string; readonly names: ReadonlyMap<string, readonly string[]> } = {
    at: "",
    names: new Map(),
  };

  constructor() {
    for (const path of ["/", "/zookeeper"]) this.plant(path, { data: "", ctime: 0, mtime: 0 });
  }

  plant(
    path: string,
    { data = null, access = OPEN, owner = BigInt(0), ctime = TIME, mtime = TIME }: Planted = {},
  ): this {
    this.#zxid += 1;
    const zxid = this.#zxid;
    this.nodes.set(path, {
      data: data === null ? null : Buffer.from(data),
      access,
      czxid: zxid,
      mzxid: zxid,
      pzxid: zxid,
      ctime,
      mtime,
      version: 0,
      cversion: 0,
      aversion: 0,
      owner,
      made: 0,
    });
    return this;
  }

  /**
   * The children, the newest first. All levels are read at once and kept until a node comes, which raises the zxid, or
   * goes: a test of 5,200 children asks for the figures of each, and each asks for this.
   */
  childrenOf(path: string): readonly string[] {
    const at = `${this.#zxid} ${this.nodes.size}`;
    if (this.#levels.at !== at) {
      const names = new Map<string, string[]>();
      for (const each of [...this.nodes.keys()].toReversed()) {
        if (each === "/") continue;
        const parent = parentOf(each);
        const name = each.slice(each.lastIndexOf("/") + 1);
        const known = names.get(parent);
        if (known === undefined) names.set(parent, [name]);
        else known.push(name);
      }
      this.#levels = { at, names };
    }
    return this.#levels.names.get(path) ?? [];
  }

  /** The code and the record of the answer. */
  answer(asked: Asked): { code: number; record: Buffer } {
    const record = new Wire();
    const code = this.#code(asked, record);
    return { code, record: code === 0 ? record.done() : Buffer.alloc(0) };
  }

  #may(node: Node, right: number): boolean {
    return node.access.some(
      ([permissions, scheme, id]) =>
        (permissions & right) !== 0 &&
        (scheme === "world" || this.identities.some(([own, of]) => own === scheme && id.split(":")[0] === of)),
    );
  }

  #stat(path: string, node: Node, to: Wire): void {
    to.long(node.czxid).long(node.mzxid).long(node.ctime).long(node.mtime);
    to.int(node.version).int(node.cversion).int(node.aversion).long(node.owner);
    to.int(node.data?.length ?? 0)
      .int(this.childrenOf(path).length)
      .long(node.pzxid);
  }

  #code(asked: Asked, to: Wire): number {
    const { name, path, version = -1 } = asked;
    if (name === "whoami") {
      to.int(this.identities.length);
      for (const [scheme, id] of this.identities) to.string(scheme).string(id);
      return 0;
    }
    if (name.startsWith("create")) return this.#create(asked, to);
    const node = this.nodes.get(path);
    if (node === undefined) return -101;
    const children = this.childrenOf(path);
    switch (name) {
      case "exists":
        if (!this.#may(node, RIGHTS.read)) return -102;
        this.#stat(path, node, to);
        return 0;
      case "getData":
        if (!this.#may(node, RIGHTS.read)) return -102;
        to.buffer(node.data);
        this.#stat(path, node, to);
        return 0;
      case "getChildren":
        if (!this.#may(node, RIGHTS.read)) return -102;
        to.int(children.length);
        for (const child of children) to.string(child);
        this.#stat(path, node, to);
        return 0;
      case "count":
        if (!this.#may(node, RIGHTS.read)) return -102;
        to.int([...this.nodes.keys()].filter((each) => each !== path && each.startsWith(path)).length);
        return 0;
      case "getAcl":
        if (!this.#may(node, RIGHTS.read | RIGHTS.admin)) return -102;
        to.int(node.access.length);
        for (const [permissions, scheme, id] of node.access) to.int(permissions).string(scheme).string(id);
        this.#stat(path, node, to);
        return 0;
      case "setData":
        if (!this.#may(node, RIGHTS.write)) return -102;
        if (version !== -1 && version !== node.version) return -103;
        this.#zxid += 1;
        Object.assign(node, { data: asked.data ?? null, version: node.version + 1, mzxid: this.#zxid });
        this.#stat(path, node, to);
        return 0;
      case "setAcl":
        if (!this.#may(node, RIGHTS.admin)) return -102;
        if (version !== -1 && version !== node.aversion) return -103;
        if ((asked.access ?? []).length === 0) return -114;
        Object.assign(node, { access: asked.access, aversion: node.aversion + 1 });
        this.#stat(path, node, to);
        return 0;
      case "delete": {
        if (path === "/" || path === "/zookeeper") return -8;
        const parent = this.nodes.get(parentOf(path));
        if (parent === undefined || !this.#may(parent, RIGHTS.delete)) return -102;
        if (version !== -1 && version !== node.version) return -103;
        if (children.length > 0) return -111;
        this.nodes.delete(path);
        return 0;
      }
      default:
        return -6;
    }
  }

  #create({ path, data = null, access = [], flags = 0 }: Asked, to: Wire): number {
    const parent = this.nodes.get(parentOf(path));
    if (parent === undefined) return -101;
    if (!this.#may(parent, RIGHTS.create)) return -102;
    if (parent.owner !== BigInt(0)) return -108;
    const usable = access.every(([, scheme]) => scheme !== "auth" || this.identities.length > 1);
    if (access.length === 0 || !usable) return -114;
    const sequential = flags === 2 || flags === 6;
    const made = sequential ? `${path}${String(parent.made).padStart(10, "0")}` : path;
    if (this.nodes.has(made)) return -110;
    parent.made += 1;
    this.plant(made, { data, access });
    to.string(made);
    this.#stat(made, this.nodes.get(made) as Node, to);
    return 0;
  }
}
