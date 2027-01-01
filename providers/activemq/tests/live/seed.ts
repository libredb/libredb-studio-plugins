/** Fills a broker through its own client library, in its own container (Seed.java), and takes messages as a consumer does. */
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Broker, copyIn, copyOut, execBehind, execInBroker } from "./stack";

const SOURCE = readFileSync(join(import.meta.dir, "Seed.java"), "utf8");

interface Library {
  readonly factory: string;
  readonly classPath: string;
  /** Where the package's interfaces are, and the release of Java the image runs at least. */
  readonly api: "javax.jms" | "jakarta.jms";
  readonly release: string;
}

function libraryOf({ engine, version }: Broker): Library {
  if (engine === "artemis") {
    return {
      factory: "org.apache.activemq.artemis.jms.client.ActiveMQConnectionFactory",
      classPath: "/opt/artemis/lib/*:/opt/activemq-artemis/lib/*",
      api: "javax.jms",
      release: "11",
    };
  }
  const isFive = version.startsWith("5.");
  return {
    factory: "org.apache.activemq.ActiveMQConnectionFactory",
    classPath: "/opt/apache-activemq/lib/*:/opt/apache-activemq/lib/optional/*",
    api: isFive ? "javax.jms" : "jakarta.jms",
    release: isFive ? "11" : "17",
  };
}

/** Compiles the seeder against the broker's own library, which needs `javac` on the path, and puts it in its container. */
export function prepareSeeder(broker: Broker, scratch: string): void {
  const { api, release } = libraryOf(broker);
  const [source, classes] = [join(scratch, "source"), join(scratch, "seed")];
  mkdirSync(source, { recursive: true });
  mkdirSync(classes, { recursive: true });
  const find = "find /opt -name '*jms-api*.jar' -o -name '*jms_2.0_spec*.jar'";
  const jar = execInBroker("sh", "-c", find).split("\n")[0] as string;
  copyOut(jar, join(scratch, "jms.jar"));
  writeFileSync(join(source, "Seed.java"), SOURCE.replaceAll("javax.jms", api));
  execFileSync(
    "javac",
    ["--release", release, "-cp", join(scratch, "jms.jar"), "-d", classes, join(source, "Seed.java")],
    { stdio: ["ignore", "ignore", "inherit"] },
  );
  copyIn(classes, "/tmp/seed");
}

type Command = readonly [name: string, ...args: (string | number)[]];

function commandLine(broker: Broker, commands: readonly Command[], client?: string): string[] {
  const { factory, classPath } = libraryOf(broker);
  // A consumer gets one message at a time, and the broker keeps what was not asked for.
  const settings = broker.engine === "artemis" ? "?consumerWindowSize=0" : "?jms.prefetchPolicy.all=1";
  return [
    ...["java", "-Xmx200m", `-Dfactory=${factory}`, ...(client === undefined ? [] : [`-Dclient=${client}`])],
    ...[
      "-cp",
      `/tmp/seed:${classPath}`,
      "Seed",
      `tcp://localhost:61616${settings}`,
      "studio",
      broker.passwords.studio as string,
    ],
    ...commands.flatMap((command, at) => [...(at === 0 ? [] : ["--"]), ...command.map(String)]),
  ];
}

/** Runs commands of the seeder in one connection, and answers the lines it wrote of its own. */
export function seed(broker: Broker, commands: readonly Command[], client?: string): string[] {
  return execInBroker(...commandLine(broker, commands, client))
    .split("\n")
    .filter((line) => line !== "" && !/log4j|SLF4J|^WARNING|\b(?:WARN|INFO)\b/.test(line));
}

/** A consumer that takes the first `count` messages of a queue and keeps them without a word, until the broker stops. */
export const hold = (broker: Broker, queue: string, count: number): void =>
  execBehind(...commandLine(broker, [["hold", queue, count]], "holder"));
