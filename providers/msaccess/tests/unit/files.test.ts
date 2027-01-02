/** What is opened, and what is refused before a reader starts. Each refusal leaves no descriptor and no path behind. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, closeSync, existsSync, openSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { build } from "esbuild";
import { openRegularFileForReading, withAccessFile } from "../../src/files";
import { fixture } from "../helpers/fixtures";
import { descriptors, numbersOpen, openedSince } from "../helpers/processes";
import { scratchFolder } from "../helpers/scratch";

const POSIX = process.platform !== "win32";
const folder = scratchFolder("files");
const at = (name: string): string => path.join(folder, name);
const inspected = (file: string) => withAccessFile(file, ({ version, bytes }) => ({ version, bytes }));

let before: ReadonlySet<string> = new Set();
beforeEach(() => {
  before = descriptors();
});
afterEach(() => {
  expect(openedSince(before)).toEqual([]);
});

test("a descriptor that is left open is seen, also where each number is asked for", () => {
  const numbers = numbersOpen();
  const fd = openSync(fixture("access-97.mdb"), "r");
  expect(openedSince(before)).toHaveLength(1);
  expect([...numbersOpen()].filter((one) => !numbers.has(one))).toEqual([String(fd)]);
  closeSync(fd);
  expect(numbersOpen().has(String(fd))).toBe(false);
});

/** The words a file is refused with, which never hold where it is. */
function refused(file: string): string {
  try {
    inspected(file);
  } catch (error) {
    const { message } = error as Error;
    expect(message).not.toContain(folder);
    return message;
  }
  throw new Error("expected a refusal");
}

describe("the versions", () => {
  test.each([
    ["access-97.mdb", "Access 97 (Jet 3)"],
    ["orders-2003.mdb", "Access 2000 to 2003 (Jet 4)"],
    ["odbc-link.accdb", "Access 2007 (ACE 12)"],
    ["calculated.accdb", "Access 2010 (ACE 14)"],
    ["orders-2019.accdb", "Access 2019 (ACE 17)"],
  ])("%s is of %s", (name, version) => {
    expect(inspected(fixture(name)).version).toBe(version);
  });

  test("one that is not known yet is refused", () => {
    const head = Buffer.alloc(4096);
    head.write("Standard ACE DB", 4, "latin1");
    head[0x14] = 7;
    writeFileSync(at("newer.accdb"), head);
    expect(refused(at("newer.accdb"))).toBe("This file was written by a version of Access this package does not know.");
  });
});

describe("a path with no Access file at it", () => {
  test("a missing one is refused and not created", () => {
    for (const missing of [at("missing.accdb"), path.join(fixture("access-97.mdb"), "below.accdb")]) {
      expect(refused(missing)).toBe("There is no file at this path on the Studio server.");
      expect(existsSync(missing)).toBe(false);
    }
  });

  test("a file that is too short or begins otherwise is refused", () => {
    for (const [name, text] of [
      ["empty.accdb", ""],
      ["short.accdb", "\0\x01\0\0Standard ACE DB\0"],
      ["text.accdb", "id,name\n1,Ada and some more text\n"],
    ] as const) {
      writeFileSync(at(name), text);
      expect(refused(at(name))).toStartWith("This is no Microsoft Access file:");
    }
  });

  test("a directory is refused", () => {
    expect(refused(folder)).toBe("The path is a directory, not a regular file.");
  });

  test.if(POSIX)("a device, a FIFO and a socket are refused at once, and so is a link to each", async () => {
    expect(Bun.spawnSync(["mkfifo", at("fifo")]).exitCode).toBe(0);
    const server = Bun.listen({ unix: at("socket"), socket: { data() {} } });
    try {
      before = descriptors();
      for (const [target, kind] of [
        ["/dev/zero", "a character device"],
        [at("fifo"), "a named pipe (FIFO)"],
        [at("socket"), "a socket"],
      ] as const) {
        expect(refused(target)).toBe(`The path is ${kind}, not a regular file.`);
        const link = at(`link-to-${path.basename(target)}`);
        symlinkSync(target, link);
        expect(refused(link)).toBe(`The path is ${kind}, not a regular file.`);
      }
    } finally {
      server.stop(true);
    }
  });

  // The first look at the path is made to miss the FIFO, as one put there right after it would be.
  test.if(POSIX)("a FIFO the first look misses is refused at once too, and not waited for", async () => {
    expect(Bun.spawnSync(["mkfifo", at("late")]).exitCode).toBe(0);
    writeFileSync(
      at("late.ts"),
      `import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { openRegularFileForReading } from ${JSON.stringify(path.join(import.meta.dir, "../../src/files.ts"))};
const regular = fs.statSync(process.argv[1]);
fs.statSync = () => regular;
syncBuiltinESMExports();
try {
  openRegularFileForReading(${JSON.stringify(at("late"))});
} catch (error) {
  console.log(error.message);
}
`,
    );
    const outfile = at("late.mjs");
    await build({ entryPoints: [at("late.ts")], outfile, bundle: true, format: "esm", platform: "node" });
    const child = Bun.spawnSync(["node", outfile], { timeout: 5_000, killSignal: "SIGKILL" });
    // The FIFO is opened in the child, so what is open here is of the build and of the child's pipes.
    before = descriptors();
    expect(child.stdout.toString()).toBe("The path is a named pipe (FIFO), not a regular file.\n");
  });

  test.if(POSIX && process.getuid?.() !== 0)("a file Studio's user may not read is told as that", () => {
    writeFileSync(at("closed.accdb"), "x");
    chmodSync(at("closed.accdb"), 0);
    expect(refused(at("closed.accdb"))).toBe("Studio may not read this file. Give its user the right to read it.");
  });

  test.if(POSIX)("another failure of the file system is told by its code alone", () => {
    symlinkSync(at("loop"), at("loop"));
    expect(refused(at("loop"))).toBe("The file could not be read (ELOOP).");
  });
});

test("the descriptor reads and cannot write", () => {
  withAccessFile(fixture("orders-2019.accdb"), ({ fd }) => {
    expect(() => writeFileSync(fd, "x")).toThrow("EBADF");
  });
  expect(() => openRegularFileForReading(folder)).toThrow("a directory");
});

test("the descriptor is closed where the work with it fails", () => {
  const failing = () =>
    withAccessFile(fixture("orders-2019.accdb"), () => {
      throw new Error("the work failed");
    });
  expect(failing).toThrow("the work failed");
});
