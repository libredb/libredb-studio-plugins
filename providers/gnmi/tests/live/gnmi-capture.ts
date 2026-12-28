/**
 * Writes tests/fixtures/<target>/capture.json: what each pinned target answers to the reads of
 * tests/helpers/captured-reads.ts, made by the package's own record.
 *
 * The record dials a relay of this process, which keeps every request with its decoded answer and passes both on, so a
 * capture holds what the target sent and nothing written by hand. The user and the passwords in it are made for the
 * fixtures. sysrepo-gnmi is built with three interfaces and a short large leaf, so its capture stays small.
 *
 * RUN, from the repository root, with Docker: bun providers/gnmi/tests/live/gnmi-capture.ts [target]
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  Client,
  credentials,
  Metadata,
  Server,
  ServerCredentials,
  type ServerDuplexStream,
  type ServerUnaryCall,
  type ServiceError,
  type sendUnaryData,
} from "@grpc/grpc-js";
import record from "../../src/index";
import { allowlistedServices } from "../../src/grpc-client";
import { ORIGIN, PASSWORD, READS, reader, USER, WRONG_PASSWORD } from "../helpers/captured-reads";
import { CAPTURED_TARGETS, type CapturedTarget, type Exchange, toStored } from "../helpers/captures";
import { openContext } from "../helpers/served";
import { makeTlsMaterial } from "../helpers/tls-material";
import { removeContainers, startContainer } from "./containers";

type Method = {
  readonly path: string;
  readonly requestSerialize: (message: object) => Buffer;
  readonly responseDeserialize: (bytes: Buffer) => object;
};

/** A server that passes each call on to `client` and keeps what passed. */
async function relay(client: Client, kept: Exchange[]): Promise<{ port: number; stop(): void }> {
  const service = allowlistedServices() as unknown as Readonly<Record<Exchange["call"], Method>>;
  const keep = (
    call: Exchange["call"],
    metadata: Metadata,
    request: object,
    messages: object[],
    error?: ServiceError,
  ) => {
    const { username, password } = metadata.getMap();
    kept.push({
      call,
      metadata: { ...(username === undefined ? {} : { username }), ...(password === undefined ? {} : { password }) },
      request: toStored(request) as object,
      messages: messages.map((message) => toStored(message) as object),
      ...(error === undefined ? {} : { status: { code: error.code, details: error.details } }),
    });
  };
  const forwarded = (metadata: Metadata): Metadata => {
    const sent = new Metadata();
    for (const name of ["username", "password"]) for (const value of metadata.get(name)) sent.set(name, value);
    return sent;
  };
  const unary =
    (name: "Capabilities" | "Get") => (call: ServerUnaryCall<object, object>, callback: sendUnaryData<object>) => {
      const { path, requestSerialize, responseDeserialize } = service[name];
      client.makeUnaryRequest(
        path,
        requestSerialize,
        responseDeserialize,
        call.request,
        forwarded(call.metadata),
        (error, answer) => {
          keep(name, call.metadata, call.request, answer === undefined ? [] : [answer], error ?? undefined);
          callback(error, answer ?? null);
        },
      );
    };
  const server = new Server({ "grpc.max_send_message_length": -1 });
  server.addService(allowlistedServices(), {
    Capabilities: unary("Capabilities"),
    Get: unary("Get"),
    Subscribe: (call: ServerDuplexStream<object, object>) => {
      const { path, requestSerialize, responseDeserialize } = service.Subscribe;
      const target = client.makeBidiStreamRequest(
        path,
        requestSerialize,
        responseDeserialize,
        forwarded(call.metadata),
      );
      const messages: object[] = [];
      let request: object = {};
      call.on("error", () => undefined);
      call.on("data", (message: object) => {
        request = message;
        target.write(message);
      });
      call.on("end", () => target.end());
      target.on("data", (message: object) => {
        messages.push(message);
        // The provider is done at the first sync and cancels, so what was sent is kept here and not at the end.
        if ((message as { sync_response?: boolean }).sync_response === true) {
          keep("Subscribe", call.metadata, request, messages);
        }
        call.write(message);
      });
      target.on("error", (error: ServiceError) => {
        if (error.code === 1) return;
        keep("Subscribe", call.metadata, request, messages, error);
        call.emit("error", { code: error.code, details: error.details });
      });
      target.on("end", () => call.end());
      call.on("cancelled", () => target.cancel());
    },
  });
  const port = await new Promise<number>((resolve, reject) =>
    server.bindAsync("127.0.0.1:0", ServerCredentials.createInsecure(), (error, bound) =>
      error ? reject(error) : resolve(bound),
    ),
  );
  return { port, stop: () => server.forceShutdown() };
}

async function capture(target: CapturedTarget): Promise<void> {
  const tls = target === "gnxi" ? makeTlsMaterial() : undefined;
  try {
    const container = await startContainer(target, {
      user: USER,
      password: PASSWORD,
      data: { INTERFACES: "3", LARGE: "300" },
      ...(tls === undefined ? {} : { tls: { directory: tls.directory, mutual: true } }),
    });
    const secure = (file: string) => Buffer.from(tls?.pem(file) ?? "");
    const client = new Client(
      `127.0.0.1:${container.port}`,
      tls === undefined
        ? credentials.createInsecure()
        : credentials.createSsl(secure("ca.crt"), secure("client.key"), secure("client.crt")),
      {
        "grpc.max_receive_message_length": -1,
        // grpc-js offers an address as the server name, which Bun's TLS refuses, so the relay asks for the certificate's name.
        ...(tls === undefined ? {} : { "grpc.ssl_target_name_override": "gnmi.test" }),
      },
    );
    const exchanges: Exchange[] = [];
    const { port, stop } = await relay(client, exchanges);
    const dialled = (password: string) => ({
      host: "127.0.0.1",
      port,
      user: USER,
      password,
      pathOrigin: ORIGIN[target],
    });
    const { impl } = record;
    const { handle } = await impl.open(openContext(dialled(PASSWORD)));
    const read = reader(impl, handle);
    for (const ask of READS[target]) {
      // A refusal of the target is an answer to keep too.
      // oxlint-disable-next-line no-await-in-loop -- one read after another on one session.
      await ask(read).catch((error: Error) => console.log(`${target}: ${error.message}`));
    }
    await read.close();
    if (target === "gnxi") {
      await impl.open(openContext(dialled(WRONG_PASSWORD))).catch((error: Error) => console.log(error.message));
    }
    stop();
    client.close();
    const distinct = new Map(exchanges.map((one) => [JSON.stringify([one.call, one.metadata, one.request]), one]));
    const directory = join(process.cwd(), "providers", "gnmi", "tests", "fixtures", target);
    mkdirSync(directory, { recursive: true });
    const provenance = {
      target,
      image: container.image,
      capturedOn: new Date().toISOString().slice(0, 10),
      capturedBy: "providers/gnmi/tests/live/gnmi-capture.ts",
      runtime: `Bun ${process.versions["bun"]}`,
      credentials: "The user and the passwords are made for the fixture.",
    };
    const lines = [...distinct.values()].map((one) => JSON.stringify(one)).join(",\n");
    const body = `{ "provenance": ${JSON.stringify(provenance, null, 2)},\n"exchanges": [\n${lines}\n] }\n`;
    writeFileSync(join(directory, "capture.json"), body);
    console.log(`${target}: ${distinct.size} exchanges, ${body.length} characters`);
  } finally {
    removeContainers();
    tls?.remove();
  }
}

const asked = process.argv.slice(2);
for (const target of CAPTURED_TARGETS) {
  // oxlint-disable-next-line no-await-in-loop -- one container at a time.
  if (asked.length === 0 || asked.includes(target)) await capture(target);
}
