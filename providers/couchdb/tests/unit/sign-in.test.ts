/** The open: a sign-in that is taken, one that is not, and a server that is another one. */
import { expect, test } from "bun:test";
import { signIn } from "../../src/sign-in";
import { BASIC, PASSWORD } from "../helpers/credentials";
import { refused, scripted } from "../helpers/scripted";

const SIGNED = { authorization: `Basic ${BASIC}`, secretForms: [PASSWORD] };
const session = { ok: true, userCtx: { name: "reader", roles: [] } };
const root = { couchdb: "Welcome", version: "3.5.4" };

const ended = (replies: Parameters<typeof scripted>[0], options = SIGNED) => signIn(scripted(replies).send, options);

test("asks who the user is, then what the server is", async () => {
  const { send, requests } = scripted({ session, root });
  expect(await signIn(send, SIGNED)).toBe("3.5.4");
  expect(requests).toEqual([{ route: "session" }, { route: "root" }]);
});

test("a server open to everyone is opened without a user, and a sign-in that got lost is not", async () => {
  const nobody = { ok: true, userCtx: { name: null, roles: [] } };
  expect(await ended({ session: nobody, root }, { authorization: undefined, secretForms: [] } as never)).toBe("3.5.4");
  await expect(ended({ session: nobody, root })).rejects.toMatchObject({
    kind: "authentication",
    message: "The server did not read the sign-in. A proxy in front of it may take the Authorization header away.",
  });
});

test("a refused sign-in asks for nothing more", async () => {
  const wrong = refused(401, "unauthorized", "Name or password is incorrect.", { route: "session" });
  const { send, requests } = scripted({ session: wrong, root });
  await expect(signIn(send, SIGNED)).rejects.toMatchObject({ kind: "authentication" });
  expect(requests).toHaveLength(1);
});

test("a version that holds the password is not repeated", async () => {
  const secret = "3.5.4-word";
  const options = { authorization: SIGNED.authorization, secretForms: [secret] };
  expect(await ended({ session, root: { ...root, version: secret } }, options)).toContain("withheld");
});

test.each<[string, unknown, unknown]>([
  ["no session", {}, root],
  ["a session that is a list", [], root],
  ["a name that is none", { userCtx: { name: 1 } }, root],
  ["no welcome", session, { version: "3.5.4" }],
  ["no version", session, { couchdb: "Welcome" }],
  ["a version of another form", session, { couchdb: "Welcome", version: "3.5.4\nX" }],
])("%s is another server", async (_what, asked, told) => {
  await expect(ended({ session: asked, root: told })).rejects.toMatchObject({
    kind: "connection",
    message: "The answer is not one of CouchDB. Check Host and Port.",
  });
});
