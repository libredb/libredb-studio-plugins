/**
 * The live check's servers, each pinned by digest, one at a time, with ports that Docker chooses on this machine alone.
 * Passwords and certificates are made for the run. Everything it starts is removed by `stopStack`, also after a failed
 * start.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, closeSync, mkdirSync, openSync, readFileSync, writeFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import manifest from "../../libredb-provider.json" with { type: "json" };
import { seed, type SeedOptions } from "./seed";
import { openWriter } from "./writer";

/** Another prefix lets two runs share one machine. */
const PREFIX = process.env.LIBREDB_LIVE_LDAP_PREFIX ?? "libredb-ldap-live";
const START_TIMEOUT_MS = 180_000;
const BASE = "dc=example,dc=test";

export interface SignIn {
  readonly user: string;
  readonly password: string;
}

export interface Stack {
  readonly product: string;
  readonly version: string;
  readonly base: string;
  readonly port: number;
  readonly tlsPort: number;
  readonly admin: SignIn;
  /** Reads what a person may, and one level not. */
  readonly reader: SignIn;
  /** Who reads the server's configuration, and where that is. */
  readonly config: (SignIn & { readonly base: string }) | undefined;
  /** A server without TLS that gives an anonymous reader no pages. */
  readonly bare: number | undefined;
  readonly ca: string;
  readonly otherCa: string;
  /** What the server takes for the reader. */
  readonly client: { readonly cert: string; readonly key: string } | undefined;
  /** What the invented passwords of the people begin with. */
  readonly word: string;
  readonly large: number;
}

export const SERVERS: readonly string[] = manifest.compatibility.flatMap(({ product, tested }) =>
  tested.map(({ version }) => `${product} ${version}`),
);

const docker = (...args: string[]): string => execFileSync("docker", args, { encoding: "utf8", stdio: "pipe" }).trim();
const inside = (name: string, ...args: string[]): string => docker("exec", `${PREFIX}-${name}`, ...args);

export function stopStack(): void {
  const found = docker("ps", "--all", "--quiet", "--filter", `name=^${PREFIX}-`);
  if (found !== "") docker("rm", "--force", "--volumes", ...found.split("\n"));
}

/** Two authorities, and a certificate of the first for the server and for a client. */
function makeCertificates(dir: string) {
  const openssl = (...args: string[]) => execFileSync("openssl", args, { cwd: dir, encoding: "utf8", stdio: "pipe" });
  const key = (name: string) => ["-newkey", "rsa:2048", "-nodes", "-keyout", name];
  for (const name of ["ca", "other"]) {
    openssl("req", "-x509", ...key(`${name}.key`), "-out", `${name}.pem`, "-days", "2", "-subj", `/CN=live ${name}`);
  }
  for (const [name, subject] of [
    ["server", "/O=Example Org/CN=localhost"],
    ["client", "/O=Example Org/OU=clients/CN=reader"],
  ] as const) {
    openssl("req", ...key(`${name}.key`), "-out", `${name}.csr`, "-subj", subject);
    writeFileSync(join(dir, "extension"), "subjectAltName=DNS:localhost,IP:127.0.0.1\n");
    const signed = ["-CA", "ca.pem", "-CAkey", "ca.key", "-CAcreateserial", "-days", "2", "-extfile", "extension"];
    openssl("x509", "-req", "-in", `${name}.csr`, ...signed, "-out", `${name}.pem`);
    chmodSync(join(dir, `${name}.key`), 0o644);
  }
  const read = (name: string) => readFileSync(join(dir, name), "utf8");
  return {
    ca: read("ca.pem"),
    otherCa: read("other.pem"),
    client: { cert: read("client.pem"), key: read("client.key") },
  };
}

function writeSeed(file: string, options: SeedOptions): void {
  const out = openSync(file, "w", 0o644);
  try {
    for (const entry of seed(options)) writeSync(out, entry);
  } finally {
    closeSync(out);
  }
}

function start(name: string, image: string, dir: string, ports: readonly number[], more: readonly string[]): string[] {
  return [
    ...["run", "--detach", "--name", `${PREFIX}-${name}`, "--cpus", "1.5", "--memory", "2g"],
    ...ports.flatMap((port) => ["--publish", `127.0.0.1::${port}`]),
    // The servers size their tables by this number, which is a million on some machines.
    ...["--ulimit", "nofile=1024:1024", "--volume", `${dir}:/live:ro`],
    ...more,
    image,
  ];
}

const logOf = (name: string): string => {
  const { stdout, stderr } = spawnSync("docker", ["logs", "--tail", "20", `${PREFIX}-${name}`], { encoding: "utf8" });
  return `${stdout}${stderr}`;
};

function portOf(name: string, port: number): number {
  try {
    return Number(docker("port", `${PREFIX}-${name}`, `${port}/tcp`).split("\n")[0]?.split(":").at(-1));
  } catch (error) {
    throw new Error(`${name} did not start:\n${logOf(name)}`, { cause: error });
  }
}

/** Waits until `holds` answers without a failure. */
async function serving(name: string, holds: () => Promise<unknown>): Promise<void> {
  const end = Date.now() + START_TIMEOUT_MS;
  for (;;) {
    try {
      // oxlint-disable-next-line no-await-in-loop -- each look follows the one before it.
      await holds();
      return;
    } catch (error) {
      if (Date.now() > end) {
        throw new Error(`${name} was not ready: ${(error as Error).message}\n${logOf(name)}`, { cause: error });
      }
    }
    // oxlint-disable-next-line no-await-in-loop -- asked again only after it was not ready.
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}

const made = (): string => `Live-${randomBytes(9).toString("hex")}`;

function imageOf(name: string): string {
  for (const { product, tested } of manifest.compatibility) {
    const found = tested.find(({ version }) => `${product} ${version}` === name);
    if (found !== undefined) return `${found.image.repository}@${found.image.digest}`;
  }
  throw new Error(`no image is pinned for ${name}: choose one of ${SERVERS.join(", ")}`);
}

type Started = Omit<Stack, "product" | "version" | "ca" | "otherCa" | "word" | "large">;

async function startOpenLdap(image: string, dir: string, isOld: boolean): Promise<Started> {
  const [admin, reader, config] = [made(), made(), made()];
  const root = `cn=admin,${BASE}`;
  const readerDn = `uid=reader,${BASE}`;
  const [schemas, modules] = isOld
    ? ["/etc/ldap/schema", "/usr/lib/ldap"]
    : ["/etc/openldap/schema", "/usr/lib/openldap"];
  const common = [
    ...["core", "cosine", "inetorgperson", "nis"].map((name) => `include ${schemas}/${name}.schema`),
    ...[`modulepath ${modules}`, "moduleload back_mdb.so"],
  ];
  writeFileSync(
    join(dir, "slapd.conf"),
    [
      ...common,
      ...(isOld ? ["moduleload back_monitor.so"] : []),
      "TLSCertificateFile /live/server.pem",
      "TLSCertificateKeyFile /live/server.key",
      "TLSCACertificateFile /live/ca.pem",
      "TLSVerifyClient try",
      `authz-regexp "cn=([^,]*),ou=clients,o=Example Org" "uid=$1,${BASE}"`,
      "database config",
      'rootdn "cn=config"',
      `rootpw ${config}`,
      "database monitor",
      `access to * by dn.exact="${root}" read by * none`,
      "database mdb",
      `suffix "${BASE}"`,
      `rootdn "${root}"`,
      `rootpw ${admin}`,
      "directory /tmp/db",
      "maxsize 4294967296",
      "index objectClass eq",
      "index uid,cn eq,sub,pres",
      "access to attrs=userPassword by anonymous auth by * none",
      `access to dn.regex="^uid=one,ou=private,${BASE}$" by * none`,
      "access to * by users read by anonymous auth",
      // A copy of another server that is not there, whose sign-in the configuration holds.
      "database mdb",
      'suffix "o=copy"',
      'rootdn "cn=copy,o=copy"',
      "directory /tmp/copy",
      `syncrepl rid=1 provider=ldap://127.0.0.1:9 type=refreshOnly retry="3600 +" searchbase="o=copy" bindmethod=simple binddn="cn=copy" credentials=${config}-copy`,
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(dir, "bare.conf"),
    [
      ...common,
      "database mdb",
      `suffix "${BASE}"`,
      "directory /tmp/bare",
      "limits anonymous size.prtotal=disabled",
      "access to * by * read",
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(dir, "users.ldif"),
    `dn: ${readerDn}\nobjectClass: inetOrgPerson\nuid: reader\ncn: Reader\nsn: Reader\nuserPassword: ${reader}\n\n`,
  );
  const script = [
    "mkdir -p /tmp/db /tmp/copy /tmp/bare",
    `cat /live/seed.ldif /live/users.ldif | slapadd -q -f /live/slapd.conf -b ${BASE}`,
    `slapadd -q -f /live/bare.conf -b ${BASE} -l /live/small.ldif`,
    "slapd -f /live/bare.conf -h ldap://0.0.0.0:3891/",
    "exec slapd -d 0 -f /live/slapd.conf -h 'ldap://0.0.0.0:3890/ ldaps://0.0.0.0:6360/'",
  ].join(" && ");
  const more = ["--user", "911:911", "--entrypoint", "sh"];
  docker(...start("openldap", image, dir, [3890, 6360, 3891], more), "-c", script);
  const signIn = { user: root, password: admin };
  const port = portOf("openldap", 3890);
  await serving("openldap", async () => (await openWriter(port, root, admin)).close());
  return {
    ...{ base: BASE, port, tlsPort: portOf("openldap", 6360), bare: portOf("openldap", 3891), admin: signIn },
    reader: { user: readerDn, password: reader },
    config: { user: "cn=config", password: config, base: "cn=config" },
    client: { cert: readFileSync(join(dir, "client.pem"), "utf8"), key: readFileSync(join(dir, "client.key"), "utf8") },
  };
}

async function start389(image: string, dir: string): Promise<Started> {
  const [admin, reader, copy] = [made(), made(), made()];
  const root = "cn=Directory Manager";
  const readerDn = `uid=reader,${BASE}`;
  // The server takes its certificate from here as it first starts.
  mkdirSync(join(dir, "tls", "ca"), { recursive: true });
  for (const [from, to] of [
    ["server.pem", "server.crt"],
    ["server.key", "server.key"],
    ["ca.pem", "ca/ca.crt"],
  ] as const) {
    writeFileSync(join(dir, "tls", to), readFileSync(join(dir, from)), { mode: 0o644 });
  }
  docker(
    ...start(
      "389ds",
      image,
      dir,
      [3389, 3636],
      [
        ...["--volume", `${join(dir, "tls")}:/data/tls`],
        ...["--env", `DS_DM_PASSWORD=${admin}`, "--env", `DS_SUFFIX_NAME=${BASE}`],
      ],
    ),
  );
  const port = portOf("389ds", 3389);
  const conf = (...args: string[]) => inside("389ds", "dsconf", "localhost", ...args);
  await serving("389ds", async () => (await openWriter(port, root, admin)).close());
  const users = [
    `dn: ${readerDn}\nobjectClass: inetOrgPerson\nuid: reader\ncn: Reader\nsn: Reader\nuserPassword: ${reader}\n`,
    `dn: ou=rights,${BASE}\nobjectClass: organizationalUnit\nou: rights\n`,
  ];
  writeFileSync(
    join(dir, "rights.ldif"),
    [
      `dn: ${BASE}`,
      "changetype: modify",
      "add: aci",
      'aci: (targetattr!="userPassword || aci")(version 3.0; acl "users read"; allow (read, search, compare) userdn="ldap:///all";)',
      "",
      `dn: uid=one,ou=private,${BASE}`,
      "changetype: modify",
      "add: aci",
      `aci: (targetattr="*")(version 3.0; acl "nobody"; deny (all) userdn="ldap:///${readerDn}";)`,
      "",
    ].join("\n"),
  );
  const ldif = "/data/ldif/live.ldif";
  inside("389ds", "sh", "-c", `mkdir -p /data/ldif && cp /live/seed.ldif ${ldif} && chmod 644 ${ldif}`);
  writeFileSync(join(dir, "users.ldif"), `${users.join("\n")}\n`);
  inside("389ds", "sh", "-c", `printf '\\n' >> ${ldif} && cat /live/users.ldif >> ${ldif}`);
  conf("backend", "create", "--suffix", BASE, "--be-name", "example");
  conf("backend", "import", "example", ldif);
  inside("389ds", "sh", "-c", `ldapmodify -x -H ldap://127.0.0.1:3389 -D '${root}' -w ${admin} -f /live/rights.ldif`);
  // An agreement with a server that is not there, whose sign-in the configuration holds.
  const manager = ["--bind-dn", "cn=copy,cn=config", "--bind-passwd", copy];
  conf("replication", "enable", "--suffix", BASE, "--role", "supplier", "--replica-id", "1", ...manager);
  const other = ["--host", "127.0.0.1", "--port", "9", "--conn-protocol", "LDAP", "--bind-method", "SIMPLE"];
  conf("repl-agmt", "create", "--suffix", BASE, ...other, ...manager, "copy");
  const signIn = { user: root, password: admin };
  return {
    ...{ base: BASE, port, tlsPort: portOf("389ds", 3636), bare: undefined, admin: signIn },
    reader: { user: readerDn, password: reader },
    config: { ...signIn, base: "cn=config" },
    client: undefined,
  };
}

async function startSamba(image: string, dir: string): Promise<Started> {
  const [admin, reader] = [made(), made()];
  const environment = { REALM: "EXAMPLE.TEST", DOMAIN: "EXAMPLE", ADMINPASS: admin, INSECURE_LDAP: "true" };
  mkdirSync(join(dir, "tls"));
  for (const [from, to] of [
    ["ca.pem", "ca.pem"],
    ["server.pem", "cert.pem"],
    ["server.key", "key.pem"],
  ] as const) {
    writeFileSync(join(dir, "tls", to), readFileSync(join(dir, from)), { mode: 0o644 });
  }
  docker(
    ...start(
      "samba",
      image,
      dir,
      [389, 636],
      [
        ...["--volume", `${join(dir, "tls")}:/etc/ssl/samba:ro`],
        ...Object.entries(environment).flatMap(([name, value]) => ["--env", `${name}=${value}`]),
      ],
    ),
  );
  const port = portOf("samba", 389);
  const user = "Administrator@EXAMPLE.TEST";
  await serving("samba", async () => (await openWriter(port, user, admin)).close());
  inside("samba", "samba-tool", "user", "create", "reader", reader);
  const told = inside("samba", "ldbadd", "-H", "/var/lib/samba/private/sam.ldb", "/live/seed.ldif");
  // It ends without a failure where it added nothing.
  if (!/^Added \d+ records successfully$/m.test(told)) throw new Error(`the directory was not added: ${told}`);
  return {
    ...{ base: "DC=example,DC=test", port, tlsPort: portOf("samba", 636), bare: undefined },
    admin: { user, password: admin },
    reader: { user: "reader@example.test", password: reader },
    config: undefined,
    client: undefined,
  };
}

/** Starts the server called `name`, with what it needs in `dir`. */
export async function startStack(name: string, dir: string, large: number): Promise<Stack> {
  const image = imageOf(name);
  stopStack();
  const { ca, otherCa } = makeCertificates(dir);
  const isSamba = name.startsWith("Samba");
  const word = made();
  const options = { base: isSamba ? "DC=example,DC=test" : BASE, isSamba, word };
  writeSeed(join(dir, "seed.ldif"), { ...options, large: isSamba ? 0 : large });
  writeSeed(join(dir, "small.ldif"), { ...options, large: 0 });
  chmodSync(dir, 0o755);
  const started = name.startsWith("OpenLDAP")
    ? await startOpenLdap(image, dir, name.endsWith("2.4.57"))
    : isSamba
      ? await startSamba(image, dir)
      : await start389(image, dir);
  const at = name.lastIndexOf(" ");
  return { ...started, product: name.slice(0, at), version: name.slice(at + 1), ca, otherCa, word, large };
}
