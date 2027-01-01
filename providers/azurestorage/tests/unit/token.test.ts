/** The token of an application: asked for once for everyone, renewed in time, let go of, and never in a sentence. */
import { afterEach, describe, expect, test } from "bun:test";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { Application } from "../../src/connection-options";
import { createTokens, type Entra, entraAt, entraOf } from "../../src/token";
import { CLIENT_SECRET, ID, tokenOf } from "../helpers/credentials";
import { loopbackEgress } from "../helpers/egress";
import { refusalOfWork } from "../helpers/served-client";

const APPLICATION: Application = {
  method: "application",
  authority: "login.microsoftonline.com",
  tenantId: ID,
  clientId: ID,
  secret: CLIENT_SECRET,
};
const signal = new AbortController().signal;
const issued = (token: string, life: unknown = 3_599, type = "Bearer") => ({
  status: 200,
  text: JSON.stringify({ token_type: type, expires_in: life, ext_expires_in: life, access_token: token }),
});

/** Entra answering what a test says, each request counted. */
function entra(answer: (asked: number, signal: AbortSignal) => unknown) {
  const forms: Readonly<Record<string, string>>[] = [];
  const double: Entra = {
    ask: async (form, given) => (await answer(forms.push({ ...form }), given)) as never,
    close: () => undefined,
  };
  return { double, forms };
}

describe("a token", () => {
  test("is asked for once for all who wait, with the secret in the form alone", async () => {
    const { double, forms } = entra(() => issued("one"));
    const tokens = createTokens(APPLICATION, double);
    expect(await Promise.all(Array.from({ length: 10 }, () => tokens.get(signal)))).toEqual(Array(10).fill("one"));
    expect(await tokens.get(signal)).toBe("one");
    expect(forms).toEqual([
      {
        client_id: ID,
        scope: "https://storage.azure.com/.default",
        client_secret: CLIENT_SECRET,
        grant_type: "client_credentials",
      },
    ]);
  });

  test("is renewed when less than five minutes of it are left", async () => {
    let now = 0;
    const { double, forms } = entra((asked) => issued(`t${asked}`, 3_600));
    const tokens = createTokens(APPLICATION, double, () => now);
    expect(await tokens.get(signal)).toBe("t1");
    now = 3_299_999;
    expect(await tokens.get(signal)).toBe("t1");
    now = 3_300_000;
    expect(await tokens.get(signal)).toBe("t2");
    expect(forms).toHaveLength(2);
  });

  test("that lives a minute is used for half of it, and not asked for with each request", async () => {
    let now = 0;
    const { double, forms } = entra((asked) => issued(`t${asked}`, 60));
    const tokens = createTokens(APPLICATION, double, () => now);
    await tokens.get(signal);
    now = 29_999;
    expect(await tokens.get(signal)).toBe("t1");
    now = 30_000;
    expect(await tokens.get(signal)).toBe("t2");
    expect(forms).toHaveLength(2);
  });

  test("is let go of by the one who was refused with it, and a newer one is kept", async () => {
    const { double } = entra((asked) => issued(`t${asked}`));
    const tokens = createTokens(APPLICATION, double);
    await tokens.get(signal);
    tokens.drop("another");
    expect(await tokens.get(signal)).toBe("t1");
    tokens.drop("t1");
    expect(await tokens.get(signal)).toBe("t2");
    tokens.drop("t1");
    expect(await tokens.get(signal)).toBe("t2");
  });

  test("outlives the cancel of one who waits, and a failed request is asked again", async () => {
    let answer: (value: unknown) => void = () => undefined;
    const { double, forms } = entra((asked) =>
      asked === 1 ? new Promise((resolve) => (answer = resolve)) : issued("b"),
    );
    const tokens = createTokens(APPLICATION, double);
    const stop = new AbortController();
    const [stopped, other] = [tokens.get(stop.signal), tokens.get(signal)];
    stop.abort();
    await expect(stopped).rejects.toMatchObject({ failureKind: "aborted" });
    answer({ status: 503, text: "" });
    expect((await refusalOfWork(other)).message).toBe("Microsoft Entra ID answered HTTP 503. Try again in a moment.");
    expect(await tokens.get(signal)).toBe("b");
    expect(forms).toHaveLength(2);
  });

  test("is not asked for after the connection was closed, and its request ends then", async () => {
    let given: AbortSignal | undefined;
    const { double, forms } = entra((_asked, of) => {
      given = of;
      return new Promise((_resolve, reject) => of.addEventListener("abort", () => reject(new Error("ended"))));
    });
    const tokens = createTokens(APPLICATION, double);
    const waiting = tokens.get(signal);
    tokens.close();
    expect(given?.aborted).toBeTrue();
    await expect(waiting).rejects.toThrow("ended");
    expect((await refusalOfWork(tokens.get(signal))).message).toBe(
      "The connection was closed before the request was sent.",
    );
    expect(forms).toHaveLength(1);
  });
});

describe("an answer that is none of Entra's", () => {
  const NONE = "The answer to the sign-in is not one of Microsoft Entra ID.";
  test.each([
    ["no JSON", { status: 200, text: "<html>" }],
    ["a list", { status: 200, text: "[]" }],
    ["another type", issued("a", 3_600, "pop")],
    ["no token", { status: 200, text: '{"token_type":"Bearer","expires_in":3600}' }],
    ["an empty token", issued("")],
    ["a token of two lines", issued("a\r\nx-other: b")],
    ["a token the header has no room for", issued("a".repeat(8_186))],
    ["a life as a text", issued("a", "3600")],
    ["a life of no time", issued("a", 59)],
    ["a life of more than a day", issued("a", 86_401)],
    ["a refusal that names no number", { status: 400, text: '{"error":"invalid_request"}' }],
    ["a page", { status: 404, text: "<html>not here</html>" }],
  ])("%s", async (_what, answer) => {
    const tokens = createTokens(APPLICATION, entra(() => answer).double);
    expect(await refusalOfWork(tokens.get(signal))).toMatchObject({ kind: "connection", message: NONE });
  });

  test("the longest token the header takes is taken, whatever the case of its type", async () => {
    const tokens = createTokens(APPLICATION, entra(() => issued("a".repeat(8_185), 60, "bearer")).double);
    expect(await tokens.get(signal)).toHaveLength(8_185);
  });
});

test.each([
  [7_000_215, "Entra refused the client secret. Enter the secret's value and not its ID."],
  [7_000_222, "The client secret has ended. Make a new one."],
  [700_016, "Entra does not know this Client ID in this directory."],
  [90_002, "Entra does not know this Tenant ID."],
  [900_023, "Entra does not know this Tenant ID."],
  [53_003, "Entra refused the sign-in (AADSTS53003)."],
])("the refusal AADSTS%d says what to do, and nothing of the server's words", async (number, sentence) => {
  const text = JSON.stringify({
    error: "invalid_client",
    error_description: `AADSTS${number}: Something about '${ID}' and ${CLIENT_SECRET}. Trace ID: 0`,
    error_codes: [number],
  });
  const tokens = createTokens(APPLICATION, entra(() => ({ status: 401, text })).double);
  expect(await refusalOfWork(tokens.get(signal))).toMatchObject({ kind: "authentication", message: sentence });
});

describe("on the wire", () => {
  const closes: (() => void)[] = [];
  afterEach(() => {
    for (const close of closes.splice(0)) close();
  });

  async function wire(answer: (response: ServerResponse) => void) {
    const seen: { request: IncomingMessage; body: string }[] = [];
    const server = createServer((request, response) => {
      const parts: Buffer[] = [];
      request
        .on("data", (part: Buffer) => parts.push(part))
        .on("end", () => {
          seen.push({ request, body: Buffer.concat(parts).toString() });
          answer(response);
        });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    closes.push(() => {
      server.close();
      server.closeAllConnections();
    });
    const { port } = server.address() as AddressInfo;
    const at = { origin: { scheme: "http", host: "localhost", port }, tls: null } as const;
    const tokens = createTokens(APPLICATION, entraOf(APPLICATION, loopbackEgress(), at));
    closes.push(() => tokens.close());
    return { seen, tokens };
  }

  test("the certificate of the host the secret goes to is checked", () => {
    expect(entraAt("login.microsoftonline.com")).toEqual({
      origin: { scheme: "https", host: "login.microsoftonline.com", port: 443 },
      tls: { rejectUnauthorized: true, identity: "login.microsoftonline.com" },
    });
  });

  test("the request is the one Microsoft documents, and its secret stands in the body alone", async () => {
    const token = tokenOf("wire");
    const { seen, tokens } = await wire((response) => response.end(issued(token).text));
    expect(await tokens.get(signal)).toBe(token);
    const [{ request, body }] = seen as [(typeof seen)[number]];
    expect([request.method, request.url]).toEqual(["POST", `/${ID}/oauth2/v2.0/token`]);
    expect(request.headers["content-type"]).toBe("application/x-www-form-urlencoded");
    expect(body).toBe(
      `client_id=${ID}&scope=https%3A%2F%2Fstorage.azure.com%2F.default&client_secret=fixture%7Esecret.of_an-application&grant_type=client_credentials`,
    );
    expect(JSON.stringify(request.headers)).not.toContain("secret");
  });

  test.each<[string, (response: ServerResponse) => void, string]>([
    [
      "a redirect",
      (response) => response.writeHead(302, { location: "http://elsewhere.example/" }).end(),
      "asked for at",
    ],
    [
      "an answer without an end",
      (response) => void response.write("x".repeat(70_000)),
      "not one of Microsoft Entra ID",
    ],
    ["a connection that breaks", (response) => response.destroy(), "check that this machine reaches it"],
  ])("%s is a failure that holds no secret", async (_what, answer, part) => {
    const { seen, tokens } = await wire(answer);
    const refused = await refusalOfWork(tokens.get(signal));
    expect(refused.kind).toBe("connection");
    expect(refused.message).toContain(part);
    expect(refused.stack).not.toContain(CLIENT_SECRET);
    expect(seen).toHaveLength(1);
  });

  test("the address is the cloud's own, over TLS that is checked", () => {
    const egress = loopbackEgress();
    entraOf(APPLICATION, egress).close();
    expect(egress.asked).toEqual(["login.microsoftonline.com"]);
  });
});
