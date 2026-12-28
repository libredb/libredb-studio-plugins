/**
 * What is asked of each captured target, in one place: tests/live/gnmi-capture.ts asks it of the real one and keeps
 * the answers, and tests/integration/gnmi-provider.test.ts asks it of the replay.
 */
import type { ExecuteAnswer, ProviderImpl } from "@libredb/provider-sdk/calls";
import type { CapturedTarget } from "./captures";
import { answered, callContext } from "./served";

/** The user and the password the fixtures are started with, made for them. */
export const USER = "reader";
export const PASSWORD = "s3cret-Pass";
export const WRONG_PASSWORD = "wr0ng-Pass";

/** The path origin each target's data answers under. */
export const ORIGIN: Readonly<Record<CapturedTarget, string>> = { "sysrepo-gnmi": "", lemming: "openconfig", gnxi: "" };

/** The calls of a record over one of its sessions. */
export function reader<H>(impl: ProviderImpl<H>, handle: H) {
  const objects = impl.objects as Required<NonNullable<ProviderImpl<H>["objects"]>>;
  return {
    top: () => objects.tree(handle, { action: "list", container: [], kind: "node" }, callContext()),
    level: (pattern?: string, { cursor = "0", count = 100 } = {}) =>
      objects.keyScan(
        handle,
        { cursor, count, level: true, ...(pattern === undefined ? {} : { pattern }) },
        callContext(),
      ),
    source: async (path: string, kind = "key") =>
      (await objects.source(handle, { path: [path], kind }, callContext())).parts[0] as unknown as Record<
        string,
        unknown
      >,
    run: async (request: object) =>
      answered(
        (await impl.console.execute(
          handle,
          { statement: JSON.stringify(request), page: { unlimited: true } },
          callContext(),
        )) as ExecuteAnswer,
      ),
    /** How the last level was read, as the overview tells a user. */
    levelWay: async () => {
      const answer = await impl.monitoring?.panel?.(handle, { panel: "overview" }, callContext());
      if (answer === undefined || !("overview" in answer)) throw new Error("no overview");
      return answer.overview.metrics?.find(({ id }) => id === "levels")?.value;
    },
    test: async () => impl.testConnection?.check?.(handle, callContext()),
    health: () => impl.health(handle, callContext()),
    close: () => impl.close(handle, callContext()),
  };
}

export type Reader = ReturnType<typeof reader>;

/** Every read the integration tests make, by target; each ends well or ends in the target's own refusal. */
export const READS: Readonly<Record<CapturedTarget, readonly ((read: Reader) => Promise<unknown>)[]>> = {
  "sysrepo-gnmi": [
    (read) => read.test(),
    (read) => read.health(),
    (read) => read.top(),
    (read) => read.level(),
    (read) => read.level("openconfig-interfaces:interfaces/"),
    (read) => read.level("openconfig-interfaces:interfaces/interface[name=Ethernet1%2F0]/"),
    (read) => read.level("libredb-gnmi-fixture:top/"),
    (read) => read.level("libredb-gnmi-fixture:top/types/"),
    (read) => read.level("libredb-gnmi-fixture:top/libredb-gnmi-augment:added/"),
    (read) => read.level("libredb-gnmi-fixture:top/pair[id=1][vrf=blue]/"),
    (read) => read.level("libredb-gnmi-fixture:top/absent/"),
    (read) => read.source("libredb-gnmi-fixture:top", "node"),
    (read) => read.source("libredb-gnmi-fixture:top/types/"),
    (read) => read.source("libredb-gnmi-fixture:top/types/uint64-max"),
    (read) => read.source("libredb-gnmi-fixture:top/types/libredb-gnmi-augment:small"),
    (read) => read.source("libredb-gnmi-fixture:top/libredb-gnmi-augment:added/"),
    (read) => read.source("libredb-gnmi-fixture:top/libredb-gnmi-augment:added/note"),
    (read) => read.source("libredb-gnmi-fixture:top/libredb-gnmi-augment:added/inner/"),
    (read) => read.source("libredb-gnmi-fixture:top/libredb-gnmi-augment:added/inner/note"),
    (read) => read.source("libredb-gnmi-fixture:top/events"),
    (read) => read.source("libredb-gnmi-fixture:top/login/"),
    (read) => read.source("libredb-gnmi-fixture:top/odd[name=*]/"),
    (read) => read.source("libredb-gnmi-fixture:top/odd[name=a%2Fb]/"),
    (read) => read.run({ get: "/interfaces" }),
    (read) => read.run({ get: "/interfaces/interface[name=Ethernet1/0]", depth: 2 }),
    (read) => read.run({ get: "/libredb-gnmi-fixture:top", depth: 2 }),
    (read) => read.run({ get: "/libredb-gnmi-fixture:top/types" }),
    (read) => read.run({ get: "/libredb-gnmi-fixture:top/absent" }),
    (read) => read.run({ get: "/interfaces", origin: "openconfig" }),
    (read) => read.run({ get: "/interfaces", type: "STATE" }),
    (read) => read.run({ once: "/interfaces/interface[name=Ethernet1/0]/state/counters" }),
    (read) => read.run({ once: "/libredb-gnmi-fixture:top/types" }),
  ],
  lemming: [
    (read) => read.test(),
    (read) => read.health(),
    (read) => read.top(),
    (read) => read.level("interfaces/"),
    (read) => read.level("interfaces/interface[name=eth0]/"),
    (read) => read.level("interfaces/interface[name=eth0]/state/"),
    (read) => read.source("interfaces/interface[name=eth0]/state/"),
    (read) => read.source("interfaces/interface[name=eth0]/state/ifindex"),
    (read) => read.source("interfaces/interface[name=absent]/"),
    (read) => read.run({ get: "/interfaces" }),
    (read) => read.run({ once: "/interfaces/interface[name=eth0]/state" }),
    (read) => read.run({ once: "/interfaces", origin: "" }),
  ],
  gnxi: [
    (read) => read.test(),
    (read) => read.health(),
    (read) => read.top(),
    (read) => read.level("interfaces/"),
    (read) => read.level("system/"),
    (read) => read.level("system/openflow/controllers/"),
    (read) => read.source("system/config/"),
    (read) => read.source("system/aaa/authentication/admin-user/config/"),
    (read) => read.run({ get: "/system/config" }),
    (read) => read.run({ get: "/system/aaa" }),
    (read) => read.run({ get: "/interfaces/interface[name=*]" }),
    (read) => read.run({ get: "/interfaces", type: "STATE" }),
    (read) => read.run({ once: "/system/config" }),
  ],
};
