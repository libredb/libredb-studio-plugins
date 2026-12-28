/**
 * The package's record as Studio serves it (`serve` of the SDK's testing kit, which holds every answer to the
 * contract), over what three real targets answered: sysrepo-gnmi, OpenConfig's lemming and gnxi's gnmi_target
 * (tests/fixtures/<target>/capture.json, written by tests/live/gnmi-capture.ts).
 */
import { afterEach, describe, expect, test } from "bun:test";
import { serve } from "@libredb/provider-sdk/testing";
import record from "../../src/index";
import { ORIGIN, PASSWORD, READS, reader, USER, WRONG_PASSWORD } from "../helpers/captured-reads";
import { CAPTURED_TARGETS, type CapturedTarget, readCapture, replay } from "../helpers/captures";
import { stopTargets } from "../helpers/fake-target";
import { openContext, refusalOf, rejection } from "../helpers/served";

afterEach(stopTargets);

const impl = serve(record);
const HIDDEN = expect.stringContaining("may be hidden from this account");

async function opened(target: CapturedTarget, password = PASSWORD) {
  const { port, received } = await replay(target);
  const fields = { host: "127.0.0.1", port, user: USER, password, pathOrigin: ORIGIN[target] };
  const { handle, serverVersion } = await impl.open(openContext(fields));
  return { read: reader(impl, handle), received, serverVersion };
}

describe("sysrepo-gnmi, which serves Get", () => {
  test("shows its modules' top nodes, and walks them by level", async () => {
    const { read, serverVersion } = await opened("sysrepo-gnmi");
    expect(serverVersion).toBe("0.7.0");
    const top = await read.top();
    const names = "objects" in top ? top.objects.map(({ name }) => name) : [];
    expect(names).toContain("openconfig-interfaces:interfaces");
    const root = await read.level();
    expect([...root.keys, ...(root.prefixes ?? [])]).toContain("openconfig-interfaces:interfaces/");
    const list = "openconfig-interfaces:interfaces/";
    expect((await read.level(list)).prefixes).toEqual(
      ["0", "1", "2"].map((n) => `${list}interface[name=Ethernet1%2F${n}]/`),
    );
    const entry = `${list}interface[name=Ethernet1%2F0]/`;
    expect(await read.level(entry)).toMatchObject({
      keys: [`${entry}name`],
      prefixes: ["config/", "hold-time/", "penalty-based-aied/", "state/", "subinterfaces/"].map((n) => entry + n),
    });
  });

  test("names thirteen awkward keys, a two-key list and another module's nodes so that each reads back", async () => {
    const { read, received } = await opened("sysrepo-gnmi");
    const top = "libredb-gnmi-fixture:top/";
    const level = await read.level(top);
    const folders = (level.prefixes ?? []).map((prefix) => prefix.slice(top.length));
    expect(folders.filter((name) => name.startsWith("odd["))).toHaveLength(13);
    expect(folders).toContain("pair[id=1][vrf=red%2F1]/");
    expect(folders).toContain("libredb-gnmi-augment:added/");
    // The target answers below this node with no prefix on the node itself.
    const added = `${top}libredb-gnmi-augment:added/`;
    const subscribed = received.filter(({ call }) => call === "Subscribe").length;
    expect(await read.level(added)).toMatchObject({ keys: [`${added}note`], prefixes: [`${added}inner/`] });
    expect(received.filter(({ call }) => call === "Subscribe")).toHaveLength(subscribed);
    expect(await read.levelWay()).toBe("Get");
    expect((await read.source(`${added}note`))["text"]).toBe('"outer"');
    expect((await read.source(`${added}inner/`))["text"]).toContain('"inner"');
    // Two modules hold a leaf of one name under types, and each has its own path.
    const { keys } = await read.level(`${top}types/`);
    expect(keys.filter((key) => key.endsWith("small"))).toEqual([
      `${top}types/libredb-gnmi-augment:small`,
      `${top}types/small`,
    ]);
    expect((await read.source(`${top}types/libredb-gnmi-augment:small`))["text"]).toBe('"another module\'s leaf"');
    expect((await read.source(`${top}odd[name=*]/`))["text"]).toContain('"value of *"');
    expect((await read.source(`${top}odd[name=a%2Fb]/`))["text"]).toContain('"value of a/b"');
    // A container that holds only containers is listed too.
    expect((await read.level(`${top}pair[id=1][vrf=blue]/`)).prefixes).toEqual([`${top}pair[id=1][vrf=blue]/deep/`]);
    expect((await read.level(`${top}absent/`)).readOutcome).toEqual({ scope: "unknown", endReason: HIDDEN });
  });

  test("answers rows with exact numbers", async () => {
    const { read } = await opened("sysrepo-gnmi");
    const interfaces = await read.run({ get: "/interfaces" });
    expect(interfaces.columns).toEqual(["name", "config", "state"]);
    expect(interfaces.rows).toHaveLength(3);
    expect(interfaces.rows[0]?.["state"]).toContain('"in-octets":"18446744073709551615"');
    const types = await read.run({ get: "/libredb-gnmi-fixture:top/types" });
    expect(types.rows).toMatchObject([
      { "int64-min": "-9223372036854775808", decimal: "9.223372036854775807", flag: "[null]", bytes: "AAEC/w==" },
    ]);
    expect(types.columns).toContain("libredb-gnmi-augment:small");
    const counters = await read.run({ once: "/interfaces/interface[name=Ethernet1/0]/state/counters" });
    expect(counters.rows).toHaveLength(1);
    expect((await read.run({ get: "/libredb-gnmi-fixture:top/absent" })).warnings).toEqual([HIDDEN]);
    const refused = refusalOf(await rejection(read.run({ get: "/interfaces", origin: "openconfig" })));
    expect(refused).toMatchObject({ kind: "query", message: expect.stringContaining("unsupported origin") });
  });

  test("shows a keyless list as an array and says that a password was withheld", async () => {
    const { read } = await opened("sysrepo-gnmi");
    const events = await read.source("libredb-gnmi-fixture:top/events");
    expect(JSON.parse(events["text"] as string)).toHaveLength(3);
    const login = await read.source("libredb-gnmi-fixture:top/login/");
    expect(login["label"]).toBe("Value (1 withheld)");
    expect(Object.keys(JSON.parse(login["text"] as string) as object)).toEqual([
      "libredb-gnmi-fixture:user",
      "libredb-gnmi-fixture:password-version",
    ]);
  });
});

describe("lemming, which serves Subscribe ONCE alone", () => {
  test("opens without Capabilities and lists its levels from ONCE", async () => {
    const { read, received, serverVersion } = await opened("lemming");
    expect(serverVersion).toBeUndefined();
    expect(await read.top()).toMatchObject({
      objects: ["components", "interfaces", "lldp", "relay-agent", "sampling", "system"].map((name) => ({ name })),
    });
    const entry = "interfaces/interface[name=eth0]/";
    expect((await read.level("interfaces/")).prefixes).toContain(entry);
    expect(await read.level(entry)).toMatchObject({ keys: [`${entry}name`], prefixes: [`${entry}state/`] });
    // Get was refused once and is not asked again.
    expect(received.filter(({ call }) => call === "Get")).toHaveLength(1);
  });

  test("reads leaves by once, a node as the list of its leaves, and nothing without the origin", async () => {
    const { read } = await opened("lemming");
    // The first level finds out that Get is not served, as it did when the answers were captured.
    await read.top();
    const state = await read.run({ once: "/interfaces/interface[name=eth0]/state" });
    expect(state.rows.map(({ value, type }) => [value, type])).toEqual([
      ["Standard Ethernet interface", "string"],
      ["true", "bool"],
      ["1", "uint"],
      ["eth0", "string"],
      ["UP", "string"],
    ]);
    const source = await read.source("interfaces/interface[name=eth0]/state/");
    expect(JSON.parse(source["text"] as string)).toHaveLength(5);
    expect((await read.source("interfaces/interface[name=eth0]/state/ifindex"))["text"]).toBe("1");
    expect((await read.source("interfaces/interface[name=absent]/"))["unavailable"]).toEqual(HIDDEN);
    expect((await read.run({ once: "/interfaces", origin: "" })).warnings).toEqual([HIDDEN]);
    expect(refusalOf(await rejection(read.run({ get: "/interfaces" }))).message).toContain('Read it with "once"');
  });
});

describe("gnxi, which checks a password", () => {
  test("opens with the right one, and refuses the wrong one without repeating it", async () => {
    const { read } = await opened("gnxi");
    expect(await read.test()).toEqual({ cautions: [] });
    const refused = refusalOf(await rejection(opened("gnxi", WRONG_PASSWORD)));
    expect(refused.kind).toBe("authentication");
    expect(refused.message).not.toContain(WRONG_PASSWORD);
    // The target did repeat it.
    const { exchanges } = readCapture("gnxi");
    expect(exchanges.some(({ status }) => status?.details.includes(`${USER}:${WRONG_PASSWORD}`))).toBe(true);
  });

  test("lists by ONCE where Get knows no wildcard, reads by Get, and withholds the admin password", async () => {
    const { read } = await opened("gnxi");
    expect((await read.level("system/")).prefixes).toEqual(
      ["aaa", "clock", "config", "openflow"].map((name) => `system/${name}/`),
    );
    const config = await read.run({ get: "/system/config" });
    expect(config.rows).toMatchObject([{ hostname: "zz-tri-dev01", "domain-name": "foo.bar.com" }]);
    const aaa = await read.run({ get: "/system/aaa" });
    expect(aaa.rows[0]?.["authentication"]).toContain('"admin-user":{"config":{}}');
    expect(aaa.warnings).toEqual([expect.stringContaining("1 value was withheld")]);
    const wild = refusalOf(await rejection(read.run({ get: "/interfaces/interface[name=*]" })));
    expect(wild).toMatchObject({ kind: "query", message: expect.stringContaining("nothing at") });
  });
});

describe.each(CAPTURED_TARGETS)("every read of %s", (target) => {
  test("is one of the three calls, a Subscribe always ONCE, and no answer holds a secret", async () => {
    const { read, received } = await opened(target);
    const answers: unknown[] = [];
    for (const ask of READS[target]) {
      // oxlint-disable-next-line no-await-in-loop -- one read after another on one session.
      answers.push(await ask(read).catch((error: Error) => error.message));
    }
    await read.close();
    for (const { call, request } of received) {
      expect(["Capabilities", "Get", "Subscribe"]).toContain(call);
      if (call === "Subscribe") expect(request.subscribe.mode).toBe("ONCE");
      if (call === "Get") for (const extension of request.extension) expect(extension.ext).toBe("depth");
    }
    const shown = JSON.stringify(answers);
    expect(shown).not.toContain("no captured answer");
    for (const secret of [PASSWORD, "fixture-secret", '"password"']) expect(shown).not.toContain(secret);
  });
});
