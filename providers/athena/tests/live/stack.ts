/**
 * The live check's server: MiniStack, the image the manifest names by its digest, in a container of this check's own
 * name with a port that Docker chooses on this machine alone, and one table over a file in it. It is given no Docker
 * socket. `stopServer` removes it, also after a failed start.
 */
import { execFileSync } from "node:child_process";
import manifest from "../../libredb-provider.json" with { type: "json" };

/** Another name lets two runs share one machine. */
const CONTAINER = process.env.LIBREDB_LIVE_ATHENA_CONTAINER ?? "libredb-athena-live";
const START_TIMEOUT_MS = 120_000;

export function stopServer(): void {
  try {
    execFileSync("docker", ["rm", "--force", "--volumes", CONTAINER], { stdio: "ignore" });
  } catch {
    // Removing what is not there is what a first start and a second stop do.
  }
}

/** Starts the server, fills it and answers its port. */
export async function startServer(): Promise<number> {
  stopServer();
  const row = manifest.compatibility.find(({ product }) => product === "MiniStack")?.tested[0];
  if (row === undefined) throw new Error("the manifest names no tested image of MiniStack");
  const image = `${row.image.repository}@${row.image.digest}`;
  const limits = ["--cpus", "2", "--memory", "2g"];
  const run = ["run", "--detach", "--name", CONTAINER, "-p", "127.0.0.1::4566", ...limits, image];
  execFileSync("docker", run, { stdio: "ignore" });
  const mapped = execFileSync("docker", ["port", CONTAINER, "4566/tcp"], { encoding: "utf8" });
  const port = Number(/:(\d+)\s/.exec(mapped)?.[1]);
  const end = Date.now() + START_TIMEOUT_MS;
  for (;;) {
    // Any answer is one of a server that is up.
    // oxlint-disable-next-line no-await-in-loop -- asked again only after it was not ready.
    const isUp = await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(2_000) }).then(
      () => true,
      () => false,
    );
    if (isUp) break;
    if (Date.now() > end) throw new Error(`MiniStack was not ready in ${START_TIMEOUT_MS / 1_000} seconds`);
    // oxlint-disable-next-line no-await-in-loop -- as above.
    await Bun.sleep(500);
  }
  await fill(port);
  return port;
}

/** One request of the fixture. MiniStack reads the service from the header and checks no signature. */
async function ask(port: number, service: string, path: string, method: string, body: string, target?: string) {
  const scope = `EXAMPLEKEYID/20260101/us-east-1/${service}/aws4_request`;
  const response = await fetch(`http://127.0.0.1:${port}${path}`, {
    method,
    body,
    headers: {
      authorization: `AWS4-HMAC-SHA256 Credential=${scope}, SignedHeaders=host, Signature=${"0".repeat(64)}`,
      ...(target === undefined ? {} : { "content-type": "application/x-amz-json-1.1", "x-amz-target": target }),
    },
  });
  if (!response.ok) throw new Error(`The fixture's ${method} ${target ?? path} answered ${response.status}`);
}

/** A bucket for results, and the table `shop.people` over one file, partitioned by a day. */
async function fill(port: number): Promise<void> {
  await ask(port, "s3", "/results", "PUT", "");
  await ask(port, "s3", "/data", "PUT", "");
  await ask(port, "s3", "/data/people/a.csv", "PUT", "1,Ada,12.50\n2,Bob,\n9007199254740993,Zoe,3.10\n");
  const glue = (operation: string, body: object) =>
    ask(port, "glue", "/", "POST", JSON.stringify(body), `AWSGlue.${operation}`);
  await glue("CreateDatabase", { DatabaseInput: { Name: "shop" } });
  const hive = "org.apache.hadoop";
  await glue("CreateTable", {
    DatabaseName: "shop",
    TableInput: {
      Name: "people",
      TableType: "EXTERNAL_TABLE",
      PartitionKeys: [{ Name: "dt", Type: "string" }],
      Parameters: { classification: "csv" },
      StorageDescriptor: {
        Columns: [
          { Name: "id", Type: "bigint", Comment: "key" },
          { Name: "name", Type: "string" },
          { Name: "price", Type: "decimal(10,2)" },
        ],
        Location: "s3://data/people/",
        InputFormat: `${hive}.mapred.TextInputFormat`,
        OutputFormat: `${hive}.hive.ql.io.HiveIgnoreKeyTextOutputFormat`,
        SerdeInfo: {
          SerializationLibrary: `${hive}.hive.serde2.lazy.LazySimpleSerDe`,
          Parameters: { "field.delim": "," },
        },
      },
    },
  });
}
