/**
 * The live check's brokers, one at a time: the two tested versions of Apache Artemis and of Apache ActiveMQ Classic, each
 * from its own image by the digest the manifest names. A broker runs in a container of this check's own name, on a
 * network that reaches nothing outside, with a port that Docker chooses on this machine alone and 1 CPU and 1.5 GB, and
 * `stopBroker` removes both, also after a failed start.
 */
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import manifest from "../../libredb-provider.json" with { type: "json" };

export type EngineId = "artemis" | "activemq";

export interface Broker {
  readonly engine: EngineId;
  readonly version: string;
  /** The port of its web console. */
  readonly port: number;
  /** The origin it takes requests from, where that is another than the package sends of its own accord. */
  readonly origin?: string;
  /** The passwords of this run by the user they are for. */
  readonly passwords: Readonly<Record<string, string>>;
}

export const BROKERS = manifest.compatibility.flatMap(({ engine, tested }) =>
  tested.map(({ version, image }) => ({
    engine: engine as EngineId,
    version,
    image: `${image.repository}@${image.digest}`,
  })),
);

/** Another prefix lets two runs share one machine. */
const PREFIX = process.env.LIBREDB_LIVE_ACTIVEMQ_PREFIX ?? "libredb-activemq-live";
const NAME = `${PREFIX}-broker`;
const NETWORK = `${PREFIX}-net`;
const START_TIMEOUT_MS = 120_000;

const docker = (...args: string[]): string =>
  execFileSync("docker", args, {
    encoding: "utf8",
    maxBuffer: 64 * 1_048_576,
    // What a command wrote besides its answer is in the error of one that failed.
    stdio: ["ignore", "pipe", "pipe"],
  });

export function stopBroker(): void {
  for (const command of [
    ["rm", "--force", "--volumes", NAME],
    ["network", "rm", NETWORK],
  ]) {
    try {
      execFileSync("docker", command, { stdio: "ignore" });
    } catch {
      // Removing what is not there is what a first start and a second stop do.
    }
  }
}

/** The passwords of a run: `studio` may do everything, `reader` may look, and `outside` may not sign in to the console. */
const makePasswords = (): Readonly<Record<string, string>> =>
  Object.fromEntries(["studio", "reader", "narrow", "outside"].map((user) => [user, randomBytes(12).toString("hex")]));

/**
 * Artemis with its instance made first, and its users and roles then: `reader` has a role that reads, lists and
 * browses, and `narrow` one that reads alone. It compares the origin of a request, as an instance of its own does.
 */
function artemisStart(passwords: Readonly<Record<string, string>>): string {
  const view = ["list*", "get*", "is*", "browse*", "count*"];
  const roles = view.map(
    (method) =>
      `s#(<access method="${method.replace("*", "\\*")}" roles="amq)"#\\1,view${method === "get*" || method === "is*" ? ",narrow" : ""}"#`,
  );
  return [
    "/docker-run.sh help > /dev/null",
    `printf '\\nreader = ${passwords.reader}\\nnarrow = ${passwords.narrow}\\noutside = ${passwords.outside}\\n' >> etc/artemis-users.properties`,
    "printf '\\nview = reader\\nnarrow = narrow\\noutside = outside\\n' >> etc/artemis-roles.properties",
    `sed -i "s/^HAWTIO_ROLES=.*/HAWTIO_ROLES='amq,view,narrow'/" etc/artemis.profile`,
    `sed -i -E '/domain="org.apache.activemq.artemis"/,/<.match>/ { ${roles.join("; ")} }' etc/management.xml`,
    "exec /docker-run.sh run",
  ].join(" && ");
}

/** ActiveMQ Classic with its own user, and with the address a published port is reached from in its address list. */
const classicStart = ({ studio, outside }: Readonly<Record<string, string>>, asItComes: boolean): string =>
  [
    "cd /opt/apache-activemq/conf",
    `printf '\\nstudio=${studio}\\noutside=${outside}\\n' >> users.properties`,
    "sed -i 's/^admins=admin/admins=admin,studio/; s/^users=user/users=user,outside/' groups.properties",
    // 5.19 keeps the users of its web console in a file of their own.
    `[ ! -f jetty-realm.properties ] || printf '\\nstudio: ${studio}, admin\\noutside: ${outside}, user\\n' >> jetty-realm.properties`,
    ...(asItComes
      ? []
      : [
          "[ ! -f jetty/jetty-security.xml ] || sed -i 's#<Item>::1</Item>#&<Item>172.16.0.0/12</Item>#' jetty/jetty-security.xml",
          "[ ! -f jetty.xml ] || sed -i 's#<value>::1</value>#<value>172.16.0.0/12</value>#' jetty.xml",
        ]),
    "exec /usr/local/bin/entrypoint.sh activemq console",
  ].join(" && ");

const portOf = (inside: number): number => Number(/:(\d+)\s/.exec(docker("port", NAME, `${inside}/tcp`))?.[1]);

const ADDRESS: Readonly<Record<EngineId, string>> = { artemis: "/console/jolokia/", activemq: "/api/jolokia/" };

/** Sends the bridge a request straight, and not through the package. */
export async function ask({ engine, port, origin, passwords }: Broker, body: unknown): Promise<string> {
  const response = await fetch(`http://127.0.0.1:${port}${ADDRESS[engine]}`, {
    method: "POST",
    headers: {
      authorization: `Basic ${Buffer.from(`studio:${passwords.studio}`).toString("base64")}`,
      origin: origin ?? "http://localhost:8161",
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(60_000),
  });
  return response.text();
}

/** Waits until the broker answers under its name, or its web server turns this address away where it may. */
async function ready(broker: Broker, mayRefuse: boolean): Promise<void> {
  const open =
    broker.engine === "artemis"
      ? { type: "read", mbean: "org.apache.activemq.artemis:broker=*", attribute: ["Active"] }
      : { type: "read", mbean: "org.apache.activemq:type=Broker,brokerName=*", attribute: ["BrokerVersion"] };
  const end = Date.now() + START_TIMEOUT_MS;
  while (Date.now() < end) {
    // oxlint-disable-next-line no-await-in-loop -- asked again only after it was not ready.
    const text = await ask(broker, open).catch(() => "");
    if (/"(?:Active|BrokerVersion)":/.test(text) || (mayRefuse && text.includes("403"))) return;
    // oxlint-disable-next-line no-await-in-loop -- as above.
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`${broker.engine} ${broker.version} did not answer after ${START_TIMEOUT_MS / 1_000} seconds`);
}

/**
 * Starts a broker. `asItComes` leaves what the image decides by itself: Artemis then takes a request from any origin,
 * and ActiveMQ Classic answers its own machine alone.
 */
export async function startBroker(
  { engine, version, image }: (typeof BROKERS)[number],
  { asItComes = false }: { readonly asItComes?: boolean } = {},
): Promise<Broker> {
  stopBroker();
  const passwords = makePasswords();
  docker("network", "create", "--opt", "com.docker.network.bridge.enable_ip_masquerade=false", NETWORK);
  const settings =
    engine === "artemis"
      ? {
          ARTEMIS_USER: "studio",
          ARTEMIS_PASSWORD: passwords.studio as string,
          ...(asItComes ? {} : { EXTRA_ARGS: "--http-host 0.0.0.0" }),
        }
      : {};
  docker(
    ...["run", "--detach", "--pull", "never", "--name", NAME, "--network", NETWORK],
    ...["--cpus", "1", "--memory", "1500m", "--ulimit", "nofile=4096:4096", "--publish", "127.0.0.1::8161"],
    ...Object.entries(settings).flatMap(([name, value]) => ["--env", `${name}=${value}`]),
    ...["--entrypoint", "bash", image, "-c"],
    engine === "artemis" ? artemisStart(passwords) : classicStart(passwords, asItComes),
  );
  const broker = {
    ...{ engine, version, port: portOf(8161), passwords },
    ...(engine === "artemis" && !asItComes ? { origin: "http://0.0.0.0" } : {}),
  };
  await ready(broker, asItComes);
  return broker;
}

/** Runs a command in the container of the broker. */
export const execInBroker = (...command: string[]): string => docker("exec", NAME, ...command);
export const copyOut = (from: string, to: string): string => docker("cp", `${NAME}:${from}`, to);
export const copyIn = (from: string, to: string): string => docker("cp", from, `${NAME}:${to}`);

/** Leaves a command running in the broker's container. */
export function execBehind(...command: string[]): void {
  spawn("docker", ["exec", "--detach", NAME, ...command], { stdio: "ignore" });
}
