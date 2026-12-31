/** The tree of the tree model: over what both versions answered, and at its bounds. */
import { describe, expect, test } from "bun:test";
import { IotdbError } from "../../src/errors";
import { describeAll, describeOne, readSource } from "../../src/objects";
import type { Reader } from "../../src/reads";
import { deviceTree } from "../../src/tree-objects";
import { VERSIONS } from "../helpers/captures";
import { overCaptures, scripted } from "../helpers/read";

const tree = deviceTree(["root"]);
const devices = (paths: readonly string[]) => ({
  columns: ["Device", "IsAligned"],
  rows: paths.map((path) => [path, "false"]),
});
const series = (paths: readonly string[]) => ({
  columns: ["Timeseries", "DataType"],
  rows: paths.map((path) => [path, "INT32"]),
});
const REFUSED = new IotdbError("permission", "no right", 803);

describe("an answer about another object than the one that was asked for is refused", () => {
  const OTHER = "The server answered about another device than the one that was asked for.";
  /** Describes `root.x.*`, whose name is a star, where the server knows the devices and series it hands on. */
  const star = (found: readonly string[], held: readonly string[]) => {
    const read = scripted((sql) => (sql.startsWith("SHOW DEVICES") ? devices(found) : series(held)));
    return describeOne(tree, read, ["root.x", "*"]);
  };

  test("a device or a series of another one, and one deeper below", async () => {
    const { columns } = await star(["root.x.`*`"], ["root.x.`*`.a", "root.x.`*`.`b.c`"]);
    expect(columns.map(({ name }) => name)).toEqual(["Time", "a", "b.c"]);
    await expect(star(["root.x.d"], ["root.x.`*`.a"])).rejects.toThrow(OTHER);
    await expect(star(["root.x.`*`"], ["root.x.`*`.a", "root.x.d.a"])).rejects.toThrow(OTHER);
    await expect(star(["root.x.`*`"], ["root.x.`*`.d.a"])).rejects.toThrow(OTHER);
  });

  test("a device that does not lie right below the container", async () => {
    const read = scripted(() => devices(["root.x.a", "root.y.b"]));
    await expect(tree.list(read, "root.x", "device")).rejects.toThrow(OTHER);
  });
});

describe.each(VERSIONS.tree)("over what %s answered", (version) => {
  const over = <T>(work: (read: Reader) => Promise<T>): Promise<T> => overCaptures(version, "tree", work);

  test("each path above a device is a container, one that is a device itself among them", async () => {
    const { containers } = await over((read) => tree.containers(read));
    expect(containers.map(({ name }) => name)).toEqual([
      "root.odd",
      "root.plant",
      "root.plant.line1",
      "root.plant.line1.pump1",
    ]);
    expect(containers[1]).toEqual({ path: ["root.plant"], name: "root.plant", level: 0 });
  });

  test("a branch shows what is below it, and itself where it is a device", async () => {
    const plant = await over((read) => deviceTree(["root", "plant"]).containers(read));
    expect(plant.containers.map(({ name }) => name)).toEqual([
      "root.plant",
      "root.plant.line1",
      "root.plant.line1.pump1",
    ]);
  });

  test("the devices right below a path", async () => {
    expect(await over((read) => tree.count(read, "root.plant.line1"))).toEqual({ device: { count: 2 } });
    const listed = await over((read) => tree.list(read, "root.plant.line1", "device"));
    expect(listed).toEqual([
      { path: ["root.plant.line1", "pump1"], name: "pump1", kind: "device" },
      { path: ["root.plant.line1", "pump2"], name: "pump2", kind: "device" },
    ]);
    const [types] = await over((read) => tree.list(read, "root.plant", "device"));
    expect(types).toMatchObject({ name: "types", status: "aligned" });
  });

  test("a name of any characters is shown as it is", async () => {
    const names = (await over((read) => tree.list(read, "root.odd", "device"))).map(({ name }) => name);
    expect(names).toHaveLength(23);
    expect(names).toEqual(expect.arrayContaining(["a.b", "b`q", "it's", 'say "x"', "*", "**", "-- x", "${x}", "温度"]));
    const { columns } = await over((read) => describeOne(tree, read, ["root.odd", "a.b"]));
    expect(columns.map(({ name }) => name)).toEqual(["Time", "s1"]);
  });

  test("a device has its time and its series", async () => {
    const { columns } = await over((read) => describeOne(tree, read, ["root.plant.line1", "pump1"]));
    expect(columns[0]).toEqual({ name: "Time", type: "TIMESTAMP", nullable: false, isPrimary: true });
    expect(columns).toContainEqual({ name: "temperature", type: "DOUBLE", nullable: true, isPrimary: false });
  });

  test("a device that is gone is told as such, and one of many is left out", async () => {
    const gone = over((read) => describeOne(tree, read, ["root.plant", "nowhere"]));
    await expect(gone).rejects.toThrow("The server no longer has it");
  });

  test("its source is its series and what the server says of it", async () => {
    const { parts } = await over((read) => readSource(tree, read, ["root.plant.line1", "pump1"], "device"));
    expect(parts.map(({ id }) => id)).toEqual(["series", "device"]);
    expect(parts[0]).toMatchObject({ text: expect.stringContaining('"unit":"C"') });
    expect(parts[1]).toMatchObject({ text: expect.stringContaining("root.plant.line1.pump1") });
  });
});

describe("a branch", () => {
  test("that is a device is shown below the path above it, alone", async () => {
    const branch = deviceTree(["root", "ln", "d1"]);
    const read = scripted((sql) => devices(/\*(?: |$)/.test(sql) ? ["root.ln.d1.sub"] : ["root.ln.d1"]));
    expect((await branch.containers(read)).containers.map(({ name }) => name)).toEqual(["root.ln", "root.ln.d1"]);
    await branch.list(read, "root.ln", "device");
    await branch.list(read, "root.ln.d1", "device");
    expect(read.asked).toEqual([
      "SHOW DEVICES root.ln.d1.**",
      "SHOW DEVICES root.ln.d1",
      "SHOW DEVICES root.ln.d1 LIMIT 10000",
      "SHOW DEVICES root.ln.d1.* LIMIT 10000",
    ]);
  });
});

describe("a bound", () => {
  const many = (count: number, pathOf: (at: number) => string) =>
    devices(Array.from({ length: count }, (_, at) => pathOf(at)));

  test("of 10,000 containers is told with the way around it, and 10,000 are shown", async () => {
    const all = await tree.containers(scripted(() => many(10_000, (at) => `root.g${at}.d`)));
    expect(all.containers).toHaveLength(10_000);
    const more = tree.containers(scripted(() => many(10_001, (at) => `root.g${at}.d`)));
    await expect(more).rejects.toThrow("Set Branch in the connection to a part of it, such as root.ln.");
  });

  test("of what a call may read is told the same way", async () => {
    const large = scripted(() => new IotdbError("byte-budget-refusal", "too large"));
    await expect(tree.containers(large)).rejects.toThrow("Set Branch in the connection");
    await expect(tree.containers(scripted(() => REFUSED))).rejects.toBe(REFUSED);
  });

  test("of 10,000 devices is told beside the whole count, with the statement that finds the rest", async () => {
    const counts = (count: unknown) =>
      tree.count(
        scripted(() => ({ columns: ["c"], rows: [[count]] })),
        "root.g",
      );
    expect(await counts("10000")).toEqual({ device: { count: 10_000 } });
    expect(await counts("100000")).toEqual({
      device: {
        count: 10_000,
        sampledFrom:
          "10,000 of 100,000 devices; SHOW DEVICES root.g.* WHERE DEVICE CONTAINS '...' in the editor finds the rest",
      },
    });
    expect(await counts(null)).toEqual({ device: { unavailable: "The server answered no number of devices." } });
  });

  test("of 5,000 series is a failure of the one device, while its source shows the first ones", async () => {
    const read = (count: number) =>
      scripted((sql) =>
        sql.startsWith("SHOW DEVICES")
          ? devices(["root.g.d"])
          : {
              columns: ["Timeseries", "DataType"],
              rows: Array.from({ length: count }, (_, at) => [`root.g.d.s${at}`, "INT32"]),
            },
      );
    expect((await describeOne(tree, read(5_000), ["root.g", "d"])).columns).toHaveLength(5_001);
    await expect(describeOne(tree, read(5_001), ["root.g", "d"])).rejects.toThrow("more than 5,000 series");
    const { parts } = await readSource(tree, read(5_001), ["root.g", "d"], "device");
    expect(parts[0]).toMatchObject({ truncated: { limit: 5_000 } });
  });
});

describe("the reading of many", () => {
  const request = { container: ["root.g"], kind: "device" };
  const answer = (gone: string, failure: Error) =>
    scripted((sql) => {
      if (sql.includes("LIMIT 10000")) return devices(["root.g.a", "root.g.b", "root.g.c"]);
      if (sql.includes(gone)) return failure;
      return sql.startsWith("SHOW DEVICES")
        ? devices([sql.slice(13)])
        : { columns: ["Timeseries", "DataType"], rows: [] };
    });

  test("leaves out the one the server refuses, and says where it was cut", async () => {
    const { details, truncated } = await describeAll(tree, answer("g.b", REFUSED), request);
    expect(details.map(({ path }) => path[1])).toEqual(["a", "c"]);
    expect(truncated).toBeUndefined();
    const cut = await describeAll(tree, answer("nothing", REFUSED), { ...request, limit: 2 });
    expect([cut.details.length, cut.truncated]).toEqual([2, { limit: 2, reason: "Only the first 2 were read." }]);
  });

  test("fails where all are refused, and with a connection that broke", async () => {
    await expect(describeAll(tree, answer("g.", REFUSED), request)).rejects.toBe(REFUSED);
    const broken = new IotdbError("connection", "gone");
    await expect(describeAll(tree, answer("g.b", broken), request)).rejects.toBe(broken);
  });
});

test("what names no object of the tree is refused, and nothing is asked", async () => {
  const read = scripted(() => devices([]));
  for (const call of [
    () => tree.list(read, "root.g", "table"),
    () => tree.list(read, "root.*", "device"),
    () => tree.count(read, "g; drop"),
    () => describeOne(tree, read, ["root.g"]),
    () => describeOne(tree, read, ["root.g", "a", "b"]),
    () => describeOne(tree, read, ["root.g", "a\nb"]),
    () => describeAll(tree, read, { container: ["root", "g"], kind: "device" }),
  ]) {
    // oxlint-disable-next-line no-await-in-loop -- one call after the other.
    await expect(call()).rejects.toMatchObject({ kind: "refused-before-send" });
  }
  expect(read.asked).toEqual([]);
});
