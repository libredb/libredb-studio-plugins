/**
 * What must not leave the package, over the served record: the password a target repeats, the device's own secrets,
 * and marks that would hide or turn a name. The targets here are made by hand to do what no captured one did.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { serve } from "@libredb/provider-sdk/testing";
import record from "../../src/index";
import { type Reader, reader } from "../helpers/captured-reads";
import {
  CAPABILITIES,
  elems,
  jsonIetf,
  type Script,
  startTarget,
  Status,
  stopTargets,
  SYNC,
  type Update,
} from "../helpers/fake-target";
import { callContext, openContext } from "../helpers/served";

afterEach(stopTargets);

const impl = serve(record);
const PASSWORD = "s3cret/Pa ss";
const LEAK = "leaked-value";

async function opened(script: Script) {
  const { port } = await startTarget(script);
  const connection = { host: "127.0.0.1", port, user: "reader", password: PASSWORD };
  const { handle, ...rest } = await impl.open(openContext(connection));
  return { read: reader(impl, handle), handle, rest };
}

/** Everything a user can be shown of the target: each answer, and each refusal's message. */
async function everything(read: Reader, node: string): Promise<string> {
  const asks = [
    () => read.top(),
    () => read.level(`${node}/`),
    () => read.source(node, "node"),
    () => read.run({ get: `/${node}` }),
    () => read.run({ once: `/${node}` }),
    () => read.test(),
    () => read.health(),
  ];
  const shown: unknown[] = [];
  for (const ask of asks) {
    // oxlint-disable-next-line no-await-in-loop -- one read after another on one session.
    shown.push(await ask().catch((error: Error) => error.message));
  }
  return JSON.stringify(shown);
}

const base64 = (text: string) => Buffer.from(text, "utf8").toString("base64");
const FORMS = [PASSWORD, base64(PASSWORD), base64(`reader:${PASSWORD}`), encodeURIComponent(PASSWORD)];

describe("a target that repeats the password", () => {
  test.each(Array.from({ length: 16 }, (_, index) => index + 1))("in the text of the status %i", async (code) => {
    const echo = new Status(code, FORMS.join(" | "));
    const refused = await opened({ capabilities: () => echo, once: () => [echo] }).then(
      ({ rest }) => JSON.stringify(rest),
      (error: Error) => error.message,
    );
    const { read } = await opened({
      get: () => echo,
      once: ({ request }) => (request.subscribe.updates_only ? [SYNC] : [echo]),
    });
    const shown = refused + (await everything(read, "a"));
    for (const form of FORMS) expect(shown).not.toContain(form);
  });

  test("in every text of Capabilities", async () => {
    for (const form of FORMS) {
      const capabilities = () => ({
        ...CAPABILITIES,
        gNMI_version: form,
        supported_models: [{ name: form, organization: form, version: form }],
      });
      // oxlint-disable-next-line no-await-in-loop -- one target after another.
      const { handle, rest } = await opened({ capabilities });
      // oxlint-disable-next-line no-await-in-loop -- the session of this round.
      const overview = await impl.monitoring?.panel?.(handle, { panel: "overview" }, callContext());
      expect(JSON.stringify([rest, overview])).not.toContain(form);
    }
  });
});

const SECRETS = [
  "password",
  "password-hashed",
  "admin-password",
  "admin-password-hashed",
  "auth-password",
  "authentication-key",
  "secret-key",
  "secret-key-hashed",
  "key-value",
  "key-clear-text",
  "ha-key",
  "ha-key-hashed",
  "wpa2-psk",
  "wpa3-psk",
  "cleartext-private-key",
  "cleartext-symmetric-key",
  "vendor:shared_secret",
];

describe("a device's secrets", () => {
  const shapes: Readonly<Record<string, readonly Update[]>> = {
    "a JSON subtree": [
      {
        path: elems("a"),
        val: jsonIetf({ list: [{ deep: Object.fromEntries(SECRETS.map((name) => [name, LEAK])) }] }),
      },
    ],
    "single leaves": SECRETS.map((name) => ({ path: elems("a", name), val: { string_val: LEAK } })),
    "a container under a secret's name": SECRETS.map((name) => ({
      path: elems("a", name, "x"),
      val: { string_val: LEAK },
    })),
    "an entry addressed by one": SECRETS.map((name) => ({
      path: elems("a", ["entry", { [name]: LEAK }]),
      val: jsonIetf({ note: "kept" }),
    })),
  };

  test.each(Object.entries(shapes))("are in no answer, as %s", async (_shape, update) => {
    const { read } = await opened({
      get: () => [{ update }],
      once: ({ request }) => (request.subscribe.updates_only ? [SYNC] : [{ update: { update } }, SYNC]),
    });
    const shown = await everything(read, "a");
    expect(shown).not.toContain(LEAK);
    expect(shown).toContain(`${SECRETS.length} values were withheld`);
  });
});

describe("hostile text", () => {
  const MARKS = "\u001b[31m\u202e\u2066\u0007";

  test("in a key or a status is written out, and in a value it stays data", async () => {
    const html = `<img src=x onerror=alert(1)>${MARKS}`;
    const update: Update[] = [
      { path: elems("a", ["entry", { name: html }]), val: jsonIetf({ note: html }) },
      { path: elems("a", "leaf"), val: jsonIetf(JSON.stringify(html)) },
    ];
    const { read } = await opened({ get: () => [{ update }] });
    const { rows } = await read.run({ get: "/a" });
    expect(rows[0]?.["path"]).toBe("/a/entry[name=<img src=x onerror=alert(1)>\\u{1b}[31m\\u{202e}\\u{2066}\\u{7}]");
    expect(rows[1]).toEqual({ path: "/a/leaf", value: html });

    const failing = await opened({ get: () => new Status(13, html) });
    const message = await failing.read.run({ get: "/a" }).catch((error: Error) => error.message);
    expect(message).toContain("\\u{1b}[31m\\u{202e}\\u{2066}\\u{7}");
    for (const mark of MARKS.replace("[31m", "")) expect(message).not.toContain(mark);
  });
});
