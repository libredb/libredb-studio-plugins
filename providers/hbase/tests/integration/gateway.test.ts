/** A gateway in front of the REST server: a path, a user and a password, and one that asks for Kerberos. */
import { describe, expect, test } from "bun:test";
import { BASIC, PASSWORD, SIGN_IN } from "../helpers/credentials";
import { MARKED, type TakeOver } from "../helpers/hbase-server";
import { openContext, refusalOf, served } from "../helpers/served";
import { session, startServer } from "../helpers/session";

const PREFIX = "/gateway/default/hbase";

/** Lets a request through that stands under the path and carries the sign-in. */
const gateway: TakeOver = (request) => {
  if (!request.path.startsWith(`${PREFIX}/`)) return { status: 404, body: MARKED };
  if (request.headers.authorization !== `Basic ${BASIC}`) {
    return { status: 401, body: MARKED, headers: { "www-authenticate": `Basic realm="${MARKED}"` } };
  }
  Object.assign(request, { path: request.path.slice(PREFIX.length) });
  return undefined;
};

test("everything goes under its path with the sign-in, a write too", async () => {
  const server = await startServer();
  server.take = gateway;
  const connection = { ...SIGN_IN, apiPath: PREFIX };
  const { run, server: same } = await session({ server, connection });
  await run("put 'orders', 'r', 'd:q', 'v'");
  expect((await run("scan 'orders'")).rows).toHaveLength(1);
  await run("deleteall 'orders', 'r'");
  expect(same.writes()).toBe(2);
  for (const { target, headers } of same.requests) {
    expect(target).toContain(` ${PREFIX}/`);
    expect(target).not.toContain(PASSWORD);
    expect(headers.authorization).toBe(`Basic ${BASIC}`);
  }
});

describe("an open", () => {
  const refused = async (take: TakeOver, connection: Readonly<Record<string, string>>) => {
    const server = await startServer();
    server.take = take;
    const refusal = await refusalOf(served().open(openContext(server.port, { connection })));
    expect(refusal.message).not.toContain(MARKED);
    expect(refusal.message).not.toContain(PASSWORD);
    return refusal;
  };

  test("without a sign-in, with another one and beside the path is told what to fill in", async () => {
    expect(await refused(gateway, { apiPath: PREFIX })).toMatchObject({
      kind: "authentication",
      message: expect.stringContaining("Fill in User and Password"),
    });
    expect(await refused(gateway, { ...SIGN_IN, password: "another", apiPath: PREFIX })).toMatchObject({
      kind: "authentication",
      message: expect.stringContaining("The server refused the user or the password."),
    });
    expect((await refused(gateway, SIGN_IN)).message).toContain("Check Host, Port and Path prefix");
  });

  test("of a server that asks for Kerberos says that it is not offered", async () => {
    const negotiate: TakeOver = () => ({ status: 401, body: MARKED, headers: { "www-authenticate": "Negotiate" } });
    for (const connection of [{}, SIGN_IN]) {
      // oxlint-disable-next-line no-await-in-loop -- one server after another.
      expect(await refused(negotiate, connection)).toMatchObject({
        kind: "authentication",
        message: expect.stringContaining("Where it asks for Kerberos, this version of Studio cannot sign in."),
      });
    }
  });
});
