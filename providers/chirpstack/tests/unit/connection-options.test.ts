import { describe, expect, test } from "bun:test";
import { readConnection } from "../../src/connection-options";
import { ChirpstackFailure } from "../../src/errors";
import { type Opening, openContext, TENANT_KEY } from "../helpers/connection";
import { passThroughEgress } from "../helpers/egress";

const TENANT = "52f14cd4-c6f1-4fbd-8f87-4025e1d49242";
const read = (opening: Opening = {}) => readConnection(openContext(opening));
function refusal(opening: Opening): string {
  try {
    read(opening);
  } catch (error) {
    if (error instanceof ChirpstackFailure && error.kind === "config") return error.message;
    throw error;
  }
  throw new Error("expected a refusal");
}

describe("the connection's fields", () => {
  test("host, port and key make the target; the port is 8080 when none is set", () => {
    const options = read({ connection: { host: "LocalHost", port: undefined } });
    expect(options.channel.target).toBe("dns:localhost:8080");
    expect(options.channel.tls).toBeUndefined();
    expect(options.apiKey).toBe(TENANT_KEY);
    expect(options.tenant).toBeUndefined();
    expect(options.facts).toMatchObject({ endpoint: "localhost:8080", tls: false });
    expect(read({ connection: { host: "::1", port: 9 } }).channel.target).toBe("dns:[::1]:9");
  });

  test("the channel never retries and reads at most 8 MiB in one message", () => {
    expect(read().channel).toMatchObject({ retries: "none", receiveCapBytes: 8 * 1024 * 1024 });
  });

  test("the Tenant ID is a UUID in either case, kept in lower case, and empty is none", () => {
    expect(read({ connection: { database: TENANT.toUpperCase() } }).tenant).toBe(TENANT);
    expect(read({ connection: { database: "" } }).tenant).toBeUndefined();
    expect(refusal({ connection: { database: "Harbour" } })).toBe(
      "Tenant ID takes the tenant's UUID, such as 52f14cd4-c6f1-4fbd-8f87-4025e1d49242, not its name. ChirpStack's web interface shows it in the tenant's address. Nothing was sent.",
    );
  });

  test("a missing key, and a key with a character no bearer token carries, are refused without repeating it", () => {
    expect(refusal({ connection: { password: "" } })).toStartWith("ChirpStack needs an API key");
    const message = refusal({ connection: { password: "spaced key" } });
    expect(message).toStartWith("The API key holds a character");
    expect(message).not.toContain("spaced");
  });

  test("a URL or host:port in Host, a bad port and a value of the wrong type are refused", () => {
    expect(refusal({ connection: { host: "http://lns.example:8080" } })).toStartWith("Host takes a name");
    expect(refusal({ connection: { host: "lns.example:8080" } })).toStartWith("Host takes a name");
    expect(refusal({ connection: { port: 70_000 } })).toContain("port");
    expect(refusal({ connection: { password: 5 } })).toContain("password must be a string");
    expect(refusal({ connection: { allowInsecureAuth: "yes" } })).toContain("allowInsecureAuth must be true or false");
  });

  test("the key goes without TLS to another machine only by consent or through a tunnel", () => {
    const away = { connection: { host: "lns.example" } };
    expect(refusal(away)).toStartWith("This connection would send its API key without TLS");
    expect(refusal({ ...away, tls: { mode: "disable" } })).toStartWith("This connection would send");
    expect(read({ connection: { ...away.connection, allowInsecureAuth: true } }).facts.tls).toBe(false);
    const tunnelled = read({ tunnelFarEnd: { host: "lns.example", port: 8080 }, connection: { port: 40_001 } });
    expect(tunnelled.channel.target).toBe("dns:127.0.0.1:40001");
    expect(tunnelled.facts.endpoint).toBe("lns.example:8080");
  });

  test("an SSL mode opens TLS under the host's name, the far end's under a tunnel", () => {
    const tls = { mode: "verify-full" as const };
    expect(read({ connection: { host: "lns.example" }, tls }).channel.tls).toMatchObject({
      verify: true,
      identity: "lns.example",
    });
    expect(read({ tls, tunnelFarEnd: { host: "lns.example", port: 443 } }).channel.tls?.identity).toBe("lns.example");
    expect(read({ tls: { mode: "require" } }).channel.tls?.verify).toBe(false);
  });

  test("every address is asked of the call's egress service, and a call without one opens nothing", () => {
    const egress = passThroughEgress();
    read({ socketEgress: egress }).channel.lookup("lns.example");
    expect(egress.asked).toEqual(["lns.example"]);
    expect(refusal({ socketEgress: null })).toContain("no socket egress service");
  });
});
