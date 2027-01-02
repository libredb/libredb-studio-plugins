/** The client against a fake server on a real socket: what a request holds, and what each way it can fail becomes. */
import { afterEach, describe, expect, test } from "bun:test";
import { type Client, createClient } from "../../src/client";
import { readConnectionOptions } from "../../src/connection-options";
import { DicomwebError } from "../../src/errors";
import type { DicomwebRequest } from "../../src/routes";
import { BASIC, PASSWORD, SECRET, SIGN_IN } from "../helpers/credentials";
import { loopbackEgress, passThroughEgress } from "../helpers/egress";
import { studies, study } from "../helpers/elements";
import { type Answer, type FakeServer, fakeServer, type Handler, refusing } from "../helpers/fake-server";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  // oxlint-disable-next-line no-await-in-loop -- a client is closed before its server is.
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function serverOf(answers: Record<string, Handler>): Promise<FakeServer> {
  const server = await fakeServer(answers);
  cleanups.push(() => server.close());
  return server;
}

interface Made {
  readonly client: Client;
  readonly server: FakeServer;
  readonly asked: readonly string[];
}

async function clientOf(answers: Record<string, Handler>, connection: Record<string, string> = SIGN_IN): Promise<Made> {
  const server = await serverOf(answers);
  const fields = { host: "127.0.0.1", port: server.port, apiPath: "/dicom-web", ...connection };
  const egress = loopbackEgress();
  const client = createClient(readConnectionOptions({ connection: fields }), egress);
  cleanups.push(() => client.close());
  return { client, server, asked: egress.asked };
}

const bounds = (timeoutMs = 5_000, signal = new AbortController().signal) => ({ signal, timeoutMs });
const READ: DicomwebRequest = { route: "studies", query: "limit=1" };
const READS = "GET /dicom-web/studies?limit=1";
const FOUND = { body: studies(1) };
const QUERY = "ModalitiesInStudy=CT,MR&PatientName=Testa%5E%C3%96%2B*&limit=2";
const SEARCH: DicomwebRequest = { route: "studies", query: QUERY, hides: ["CT,MR", "Testa^Örnek*"] };
const SEARCHES = `GET /dicom-web/studies?${QUERY}`;

async function refusal(work: Promise<unknown>): Promise<DicomwebError> {
  const error = await work.then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  if (!(error instanceof DicomwebError)) throw new Error(`expected a refusal, got ${String(error)}`);
  return error;
}

describe("a request", () => {
  test("is a GET of its address as it was written, the plain comma of a list in it, and carries no body", async () => {
    const { client, server } = await clientOf({ [SEARCHES]: FOUND });
    expect((await client.send(SEARCH, bounds())).rows).toEqual(studies(1));
    const [{ target, text, headers } = { target: "", text: "", headers: {} }] = server.requests;
    expect([target, text]).toEqual([SEARCHES, ""]);
    expect(headers).toMatchObject({
      accept: "application/dicom+json",
      authorization: BASIC,
      "cache-control": "no-cache",
      "user-agent": "LibreDB-Studio",
    });
  });

  test("of metadata has its UIDs in the path, and no parameters", async () => {
    const target = "GET /dicom-web/studies/1.2/series/1.3/metadata";
    const { client, server } = await clientOf({ [target]: FOUND });
    await client.send({ route: "seriesMetadata", uids: { study: "1.2", series: "1.3" } }, bounds());
    expect(server.asked()).toEqual([target]);
  });

  test("without a sign-in carries no credential", async () => {
    const { client, server } = await clientOf({ [READS]: FOUND }, {});
    await client.send(READ, bounds());
    expect(server.requests[0]?.headers).not.toHaveProperty("authorization");
  });

  test("through a tunnel names the archive as it is called there, and so does the one for a token of its own", async () => {
    const token = { body: { access_token: "issued", token_type: "Bearer", expires_in: 300 } };
    const server = await serverOf({ [READS]: FOUND, "POST /oauth2/token": token });
    const signIn = {
      authMethod: "oauth",
      user: "studio",
      password: SECRET,
      tokenUrl: "http://archive.test:8042/oauth2/token",
    };
    const connection = { host: "127.0.0.1", port: server.port, apiPath: "/dicom-web", ...signIn };
    const egress = loopbackEgress();
    const client = createClient(
      readConnectionOptions({ connection, tunnelFarEnd: { host: "archive.test.", port: 8_042 } }),
      egress,
    );
    cleanups.push(() => client.close());
    await client.send(READ, bounds());
    expect(server.requests.map(({ target, headers }) => [target, headers.host])).toEqual([
      ["POST /oauth2/token", "archive.test:8042"],
      [READS, "archive.test:8042"],
    ]);
    expect(new Set(egress.asked)).toEqual(new Set(["127.0.0.1"]));
  });

  test("through a tunnel names another token address as it is called itself", async () => {
    const token = { body: { access_token: "issued", token_type: "Bearer", expires_in: 300 } };
    const issuer = await serverOf({ "POST /token": token });
    const server = await serverOf({ [READS]: FOUND });
    const tokenUrl = `http://127.0.0.1:${issuer.port}/token`;
    const signIn = { authMethod: "oauth", user: "studio", password: SECRET, tokenUrl };
    const connection = { host: "127.0.0.1", port: server.port, apiPath: "/dicom-web", ...signIn };
    const tunnelFarEnd = { host: "archive.test", port: 8_042 };
    const client = createClient(readConnectionOptions({ connection, tunnelFarEnd }), loopbackEgress());
    cleanups.push(() => client.close());
    await client.send(READ, bounds());
    expect([issuer.requests[0]?.headers.host, server.requests[0]?.headers.host]).toEqual([
      `127.0.0.1:${issuer.port}`,
      "archive.test:8042",
    ]);
  });
});

describe("an answer", () => {
  test("keeps its digits, and has a weight", async () => {
    const { client } = await clientOf({ [READS]: { body: '[{"00180050":{"vr":"DS","Value":[6.30]}}]' } });
    const { rows, weight } = await client.send(READ, bounds());
    expect(JSON.stringify(rows)).toBe('[{"00180050":{"vr":"DS","Value":[6.30]}}]');
    expect(weight).toBeGreaterThan(41);
  });

  test("of nothing is 204 or an empty list", async () => {
    for (const answer of [{ status: 204, body: "" }, { body: [] }, { body: "[\n]\n" }]) {
      // oxlint-disable-next-line no-await-in-loop -- one server after another, so a failure names its own.
      const { client } = await clientOf({ [READS]: answer });
      // oxlint-disable-next-line no-await-in-loop -- as above.
      expect((await client.send(READ, bounds())).rows).toEqual([]);
    }
  });

  test("brings the archive's warning", async () => {
    const warning = '299 127.0.0.1:8042 "There is more"';
    const { client } = await clientOf({ [READS]: { ...FOUND, headers: { warning } } });
    expect((await client.send(READ, bounds())).said).toBe("There is more");
    const silent = await clientOf({ [READS]: FOUND });
    expect((await silent.client.send(READ, bounds())).said).toBeUndefined();
  });
});

describe("an answer that is not shown", () => {
  test.each<[string, Handler, string]>([
    ["a web page", { body: "<!doctype html>" }, "The archive's answer is not one of DICOMweb. Nothing of it is shown."],
    ["an empty text", { body: "" }, "The archive's answer is not one of DICOMweb."],
    ["another JSON", { body: { ok: true } }, "The archive's answer is not one of DICOMweb."],
    ["a list of something else", { body: [study(1), 7] }, "The archive's answer is not one of DICOMweb."],
    ["a part of the rows", { status: 206, ...FOUND }, "The archive answered 206: it gave no reason."],
    ["one that is encoded", { headers: { "content-encoding": "gzip" }, ...FOUND }, "content-encoding gzip"],
    ["one that is nested too deep", { body: `${"[".repeat(201)}${"]".repeat(201)}` }, "nests deeper than 200 levels"],
  ])("%s", async (_what, answer, sentence) => {
    const { client } = await clientOf({ [READS]: answer });
    expect((await refusal(client.send(READ, bounds()))).message).toContain(sentence);
  });

  test("one that repeats the credential, in any form", async () => {
    for (const held of [PASSWORD, BASIC.slice(6), encodeURIComponent(PASSWORD)]) {
      // oxlint-disable-next-line no-await-in-loop -- one server after another, so a failure names its own.
      const { client } = await clientOf({ [READS]: { body: [study(1, { PatientID: `x ${held} y` })] } });
      // oxlint-disable-next-line no-await-in-loop -- as above.
      const { message } = await refusal(client.send(READ, bounds()));
      expect(message).toStartWith("The archive's answer repeats what this connection signs in with");
      expect(message).not.toContain(held);
    }
  });
});

describe("a request that fails", () => {
  test("repeats no value of the search", async () => {
    const { client } = await clientOf({
      [SEARCHES]: refusing(400, "Unknown name TESTA^ÖRNEK, Testa%5E%C3%96rnek, CT"),
    });
    const { kind, message } = await refusal(client.send(SEARCH, bounds()));
    expect([kind, message]).toEqual([
      "query",
      "The archive refused the search: Unknown name [value]^[value], [value]%5E[value], [value].",
    ]);
  });

  test("with a redirect goes nowhere else", async () => {
    const other = await serverOf({});
    const { client } = await clientOf({
      [READS]: { status: 302, headers: { location: `http://127.0.0.1:${other.port}/dicom-web/studies` } },
    });
    const { kind, message } = await refusal(client.send(READ, bounds()));
    expect(kind).toBe("connection");
    expect(message).toStartWith("The archive answered with a redirect, which is not followed");
    expect(other.sockets.dialled).toBe(0);
  });

  test("with a 401 to a typed credential is sent once", async () => {
    const { client, server } = await clientOf({ [READS]: refusing(401) });
    expect((await refusal(client.send(READ, bounds()))).kind).toBe("authentication");
    expect(server.requests).toHaveLength(1);
  });

  test("for its time names the time of its call", async () => {
    const { client } = await clientOf({ [READS]: () => undefined });
    const late = await refusal(client.send(READ, { ...bounds(60), callMs: 30_000 }));
    expect([late.kind, late.message]).toEqual(["timeout", "The archive did not answer within 30 seconds."]);
    expect((await refusal(client.send(READ, bounds(0)))).message).toBe("No time was left to send the request.");
  });

  test("by a cancel says so, and is not sent where that came first", async () => {
    const stop = new AbortController();
    const { client, server } = await clientOf({ [READS]: () => void stop.abort() as undefined });
    expect((await refusal(client.send(READ, bounds(5_000, stop.signal)))).kind).toBe("cancelled");
    expect((await refusal(client.send(READ, bounds(5_000, stop.signal)))).kind).toBe("cancelled");
    expect(server.requests).toHaveLength(1);
  });

  test("by the close says so", async () => {
    const made = await clientOf({ [READS]: () => void made.client.close() as undefined });
    const during = await refusal(made.client.send(READ, bounds()));
    expect([during.kind, during.message]).toEqual([
      "connection",
      "The connection was closed before the archive answered.",
    ]);
    expect((await refusal(made.client.send(READ, bounds()))).message).toBe(
      "The connection was closed before the request was sent.",
    );
  });

  test("where nothing listens names the fields to check", async () => {
    const { client, server } = await clientOf({});
    await server.close();
    const { kind, message } = await refusal(client.send(READ, bounds()));
    expect(kind).toBe("connection");
    expect(message).toEndWith("Check Host, Port, SSL / TLS and the network path.");
  });
});

describe("with OAuth2 client credentials", () => {
  const TOKENS = "POST /token";
  const oauth = { authMethod: "oauth", user: "client", password: SECRET, oauthScope: "openid profile" };
  const token = (access: string, more: object = {}): Answer => ({
    body: { access_token: access, token_type: "Bearer", expires_in: 3_600, ...more },
  });
  /** A client whose token address is another server, by a name only the egress service knows. */
  async function signedIn(tokens: Handler, answers: Record<string, Handler>) {
    const issuer = await serverOf({ [TOKENS]: tokens });
    const made = await clientOf(answers, {
      ...oauth,
      tokenUrl: `http://127.0.0.1:${issuer.port}/token`,
    });
    return { ...made, issuer };
  }

  test("a token is asked for once, for requests at the same time, and sent with each", async () => {
    const { client, server, issuer } = await signedIn(token("issued-token-1"), { [READS]: FOUND });
    await Promise.all([client.send(READ, bounds()), client.send(READ, bounds())]);
    expect(issuer.requests).toHaveLength(1);
    const [asked] = issuer.requests;
    expect(new URLSearchParams(asked?.text)).toEqual(
      new URLSearchParams({ grant_type: "client_credentials", scope: oauth.oauthScope }),
    );
    const basic = Buffer.from(`client:${encodeURIComponent(SECRET)}`).toString("base64");
    expect(asked?.headers).toMatchObject({ authorization: `Basic ${basic}`, accept: "application/json" });
    expect(server.requests.map(({ headers }) => headers.authorization)).toEqual([
      "Bearer issued-token-1",
      "Bearer issued-token-1",
    ]);
  });

  test("a token the archive refuses is asked for once more, and the request with it", async () => {
    let issued = 0;
    const { client, server, issuer } = await signedIn(
      () => {
        issued += 1;
        return token(`issued-token-${issued}`);
      },
      { [READS]: ({ headers }) => (headers.authorization === "Bearer issued-token-2" ? FOUND : refusing(401)) },
    );
    expect((await client.send(READ, bounds())).rows).toHaveLength(1);
    expect([issuer.requests.length, server.requests.length]).toEqual([2, 2]);
  });

  test("a second refusal is the answer", async () => {
    const { client, server, issuer } = await signedIn(token("issued-token-1"), { [READS]: refusing(401) });
    const { kind, message } = await refusal(client.send(READ, bounds()));
    expect(kind).toBe("authentication");
    expect(message).toStartWith("The archive refused a token that was just issued.");
    expect([issuer.requests.length, server.requests.length]).toEqual([2, 2]);
  });

  test("a token is asked for again a minute before its end", async () => {
    const { client, issuer } = await signedIn(token("issued-token-1", { expires_in: 61 }), { [READS]: FOUND });
    await client.send(READ, bounds());
    await client.send(READ, bounds());
    expect(issuer.requests).toHaveLength(1);
    const short = await signedIn(token("issued-token-1", { expires_in: 59 }), { [READS]: FOUND });
    await short.client.send(READ, bounds());
    await short.client.send(READ, bounds());
    expect(short.issuer.requests).toHaveLength(2);
  });

  test.each(["3600", JSON.rawJSON("3600.0"), null])("a life of %p is taken", async (expires) => {
    const { client, issuer } = await signedIn(token("issued-token-1", { expires_in: expires }), { [READS]: FOUND });
    await client.send(READ, bounds());
    await client.send(READ, bounds());
    expect(issuer.requests).toHaveLength(1);
  });

  test("an answer that repeats the token or the secret is not shown", async () => {
    for (const held of ["issued-token-0001", SECRET]) {
      // oxlint-disable-next-line no-await-in-loop -- one server after another, so a failure names its own.
      const { client } = await signedIn(token("issued-token-0001"), {
        [READS]: { body: [study(1, { PatientID: held })] },
      });
      // oxlint-disable-next-line no-await-in-loop -- as above.
      expect((await refusal(client.send(READ, bounds()))).message).not.toContain(held);
    }
  });

  test.each<[string, Handler, string, string]>([
    [
      "a wrong secret",
      { status: 400, body: { error: "invalid_client" } },
      "authentication",
      "The token address refused the client: invalid_client.",
    ],
    [
      "a web page",
      { body: "<html>" },
      "connection",
      "The token address answered, and with no bearer token. Check Token address.",
    ],
    ["another type", token("t", { token_type: "mac" }), "connection", "with no bearer token"],
    ["a token with a blank", token("a b"), "connection", "with no bearer token"],
    [
      "a life that is none",
      token("t", { expires_in: -1 }),
      "connection",
      "expires_in beside it is no number of seconds",
    ],
    ["a life of none", token("t", { expires_in: "0" }), "connection", "expires_in beside it is no number of seconds"],
    ["a life in words", token("t", { expires_in: "1h" }), "connection", "expires_in beside it is no number of seconds"],
    [
      "a redirect",
      { status: 307, headers: { location: "http://127.0.0.1:1/" } },
      "connection",
      "so the client secret goes nowhere else",
    ],
  ])("%s at the token address is told, and nothing is asked of the archive", async (_what, tokens, kind, sentence) => {
    const { client, server } = await signedIn(tokens, { [READS]: FOUND });
    const error = await refusal(client.send(READ, bounds()));
    expect(error.kind).toBe(kind as DicomwebError["kind"]);
    expect(error.message).toContain(sentence);
    expect(server.requests).toEqual([]);
  });

  test("the token address is reached through the egress service by its own name", async () => {
    const issuer = await serverOf({ [TOKENS]: token("issued-token-1") });
    const server = await serverOf({ [READS]: FOUND });
    const connection = {
      host: "archive.test",
      port: server.port,
      apiPath: "/dicom-web",
      ...oauth,
      tokenUrl: `http://login.test:${issuer.port}/token`,
      allowInsecureAuth: true,
    };
    const egress = loopbackEgress();
    const client = createClient(readConnectionOptions({ connection }), egress);
    cleanups.push(() => client.close());
    await client.send(READ, bounds());
    expect(egress.asked.toSorted()).toEqual(["archive.test", "login.test"]);
    expect(issuer.requests).toHaveLength(1);
  });
});

test("four requests are out at once, and a further one waits", async () => {
  const waiting: (() => void)[] = [];
  const { client, server } = await clientOf({
    [READS]: (_request, response) => {
      waiting.push(() => response.end(JSON.stringify(FOUND.body)));
      return undefined;
    },
  });
  const sent = Array.from({ length: 5 }, () => client.send(READ, bounds()));
  // oxlint-disable-next-line no-await-in-loop -- a wait for the server to be reached.
  while (waiting.length < 4) await Bun.sleep(5);
  await Bun.sleep(50);
  expect(server.requests).toHaveLength(4);
  while (server.requests.length < 5 || waiting.length > 0) {
    waiting.splice(0).forEach((answer) => answer());
    // oxlint-disable-next-line no-await-in-loop -- as above.
    await Bun.sleep(5);
  }
  expect(await Promise.all(sent)).toHaveLength(5);
  expect(server.sockets.dialled).toBe(4);
});

test("a refusal of the egress service reaches the caller as it is", async () => {
  const refused = new Error("Studio refuses this address");
  const egress = {
    ...passThroughEgress(),
    lookup: () => {
      throw refused;
    },
  };
  const fields = { host: "127.0.0.1", port: 9, apiPath: "/dicom-web" };
  expect(() => createClient(readConnectionOptions({ connection: fields }), egress)).toThrow(refused);
});
