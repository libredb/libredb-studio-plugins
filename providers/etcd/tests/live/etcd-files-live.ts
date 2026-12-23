/**
 * Live check of a key's value as a file, both ways, against etcd v3.7.2 servers of its own: `objects.content` (#152)
 * and `objects.upload` (#197), through the served record and the real client.
 *
 * WHY IT CANNOT BE A UNIT TEST. The unit tests' server is a store written from etcd's documentation: only etcd says that
 * a compare of `mod_revision` 0 holds for an absent key, that a put with `ignore_lease` keeps the lease, how large a
 * request it takes and what it answers past that, and what a full database holds after it refused a write.
 *
 * SETUP: Docker, and the image below, which it pulls where it is absent. It starts two containers on ports of their
 * own on 127.0.0.1, one with etcd's defaults and one whose request bound and quota are small, and removes both. No user
 * signs in: what a user may not write is held by the unit tests, in the words the evidence run captured.
 *
 * RUN, from providers/etcd:
 *   bun run live:files
 *
 * The test runner never collects it. It exits non-zero when any check fails.
 */
// oxlint-disable no-await-in-loop -- the checks run one at a time on purpose: each reads what the server holds after the one before.
import { createHash, randomBytes } from "node:crypto";
import type { UploadExpected } from "@libredb/provider-sdk/calls";
import { UPLOAD_PART_BYTES } from "@libredb/provider-sdk/calls";
import manifest from "../../libredb-provider.json" with { type: "json" };
import { EDITOR, READ_ONLY_CONNECTION, rejection, servedProvider } from "../helpers/served";

const IMAGE = "gcr.io/etcd-development/etcd@sha256:7c6c239825d00e3f6328a69caafd54be92063acf0c2ce78b8394699f52b75dc3";
const MAX_BYTES = manifest.engines[0].objects.objectKinds.find((kind) => kind.takesUpload !== undefined)?.takesUpload
  ?.maxBytes as number;

const started: string[] = [];
let failed = 0;

function check(name: string, passed: boolean, seen: unknown): void {
  if (!passed) failed += 1;
  console.log(`${passed ? "PASS" : "FAIL"}  ${name}${passed ? "" : `\n      saw ${JSON.stringify(seen)}`}`);
}

async function docker(...words: string[]): Promise<string> {
  const child = Bun.spawn(["docker", ...words], { stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (code !== 0) throw new Error(`docker ${words[0]} exited ${code}: ${err}`);
  return out.trim();
}

/** Starts an etcd with `flags` and answers its port and an etcdctl run inside it. */
async function etcd(...flags: string[]) {
  const listen = "http://0.0.0.0:2379";
  const id = await docker(
    ...["run", "-d", "--memory", "512m", "-p", "127.0.0.1::2379", IMAGE, "/usr/local/bin/etcd"],
    ...["--listen-client-urls", listen, "--advertise-client-urls", listen, ...flags],
  );
  started.push(id);
  const port = Number((await docker("port", id, "2379")).split(":").at(-1));
  const ctl = (...words: string[]) => docker("exec", id, "/usr/local/bin/etcdctl", ...words);
  for (let tries = 0; ; tries += 1) {
    try {
      await ctl("endpoint", "health");
      return { port, ctl };
    } catch (error) {
      if (tries === 40) throw error;
      await Bun.sleep(250);
    }
  }
}

/** The files of one connection to `port`, in the words the checks read. */
async function files(port: number, connection: Record<string, string> = {}, policy = EDITOR) {
  const provider = servedProvider({ connection: { host: "127.0.0.1", port, ...connection }, policy });
  await provider.connect();
  const target = (key: string) => ({ path: [key], kind: "key" });
  return {
    look: (key: string) => provider.uploadObject({ action: "look", ...target(key) }),
    put: (key: string, expected: UploadExpected, bytes: Uint8Array) =>
      provider.uploadObject({ action: "whole", ...target(key), expected, mediaType: null, bytes }),
    /** The key's whole value, read as a download reads it. */
    async saved(key: string): Promise<Buffer> {
      const stat = await provider.statObjectContent([key], "key");
      if (!("size" in stat)) throw new Error(`${key} has no content: ${JSON.stringify(stat)}`);
      const chunks: Uint8Array[] = [];
      const step = 4_194_304;
      for (let offset = 0; offset < stat.size; offset += step) {
        const length = Math.min(step, stat.size - offset);
        const { size, revision } = stat;
        const read = await provider.readObjectContent({ ...target(key), revision, size, offset, length });
        if (!("bytes" in read)) throw new Error(`${key} changed while it was read`);
        chunks.push(read.bytes);
      }
      return Buffer.concat(chunks);
    },
    query: (text: string) => provider.query(text),
    close: () => provider.disconnect(),
  };
}

const ABSENT: UploadExpected = { state: "absent" };
const hash = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const words = (error: unknown) => (error instanceof Error ? error.message : JSON.stringify(error));
/** The look's own revision, as the host hands it back. */
function seen(looked: unknown): UploadExpected {
  const { there } = looked as { there: { revision: string } | null };
  return there === null ? ABSENT : { state: "revision", revision: there.revision };
}

async function defaults(): Promise<void> {
  const { port, ctl } = await etcd();
  const { look, put, saved, query, close } = await files(port);

  const binary = randomBytes(1_048_576);
  check("a key that is absent is nothing", Bun.deepEquals(await look("/f/new"), { there: null }), await look("/f/new"));
  const first = await put("/f/new", ABSENT, binary);
  check("1 MiB of random bytes is stored", Bun.deepEquals(first, { size: 1_048_576, notices: [] }), first);
  check("and comes back with equal bytes", hash(await saved("/f/new")) === hash(binary), "another hash");

  const stale = seen(await look("/f/new"));
  await ctl("put", "/f/new", "theirs");
  const changed = await put("/f/new", stale, randomBytes(8));
  check("a key written after the look is not overwritten", Bun.deepEquals(changed, { changed: true }), changed);
  check("and holds the other write", (await saved("/f/new")).toString() === "theirs", "another value");
  const made = await put("/f/new", ABSENT, randomBytes(8));
  check("a key made after the look is not overwritten", Bun.deepEquals(made, { changed: true }), made);
  const beforeDelete = seen(await look("/f/new"));
  await ctl("del", "/f/new");
  const gone = await put("/f/new", beforeDelete, randomBytes(8));
  check("a key deleted after the look is not made again", Bun.deepEquals(gone, { changed: true }), gone);

  const lease = (await ctl("lease", "grant", "600")).split(" ")[1];
  await ctl("put", "/f/leased", "old", `--lease=${lease}`);
  await ctl("put", "/f/other", "x");
  const replaced = (await put("/f/leased", seen(await look("/f/leased")), Buffer.from("new"))) as {
    notices: readonly string[];
  };
  check(
    "a replaced value is told with its lease",
    replaced.notices.length === 2 && replaced.notices[1].includes(lease),
    replaced,
  );
  check("the key keeps its lease", (await ctl("lease", "timetolive", lease, "--keys")).includes("/f/leased"), lease);
  const revision = /--rev=(\d+)/.exec(replaced.notices[0])?.[1] ?? "none";
  const old = await query(`get /f/leased --rev=${revision}`);
  check("the old value is read at the revision the notice names", JSON.stringify(old.rows).includes("old"), old.rows);
  const empty = await put("/f/empty", ABSENT, new Uint8Array(0));
  check("an empty file is an empty value", Bun.deepEquals(empty, { size: 0, notices: [] }), empty);

  // The bound counts the request's own bytes, so the largest file that fits is a little below it.
  const largest = await put("/f/large", ABSENT, randomBytes(MAX_BYTES - 1_024));
  check(
    "a file 1 KiB under the stated bound is stored",
    Bun.deepEquals(largest, { size: MAX_BYTES - 1_024, notices: [] }),
    largest,
  );
  const over = words(await rejection(put("/f/over", ABSENT, randomBytes(MAX_BYTES))));
  check("one of exactly the bound is refused in etcd's sentence", over.includes("request is too large"), over);
  check("and nothing is stored", Bun.deepEquals(await look("/f/over"), { there: null }), await look("/f/over"));
  check("the bound is one part", MAX_BYTES < UPLOAD_PART_BYTES, MAX_BYTES);

  await ctl("put", "/tenant/cm", "--", "k8s:enc:aescbc:v1:key1:x");
  const withheld = JSON.stringify(await look("/tenant/cm"));
  check("a Kubernetes value takes no file", withheld.includes("holds a Kubernetes value"), withheld);
  await close();

  const readOnly = await files(port, {}, READ_ONLY_CONNECTION);
  const looked = JSON.stringify(await readOnly.look("/f/ro"));
  check("a read-only connection refuses the look", looked.includes("This connection is read-only"), looked);
  const refused = words(await rejection(readOnly.put("/f/ro", ABSENT, Buffer.from("x"))));
  check("and the write", refused.includes("This connection is read-only"), refused);
  check("with nothing stored", (await ctl("get", "/f/ro")) === "", await ctl("get", "/f/ro"));
  await readOnly.close();
}

async function small(): Promise<void> {
  const { port, ctl } = await etcd("--max-request-bytes", "65536", "--quota-backend-bytes", "2097152");
  const { look, put, saved, close } = await files(port);
  const over = words(await rejection(put("/s/over", ABSENT, randomBytes(100_000))));
  check("a server with a lower request bound refuses in its own sentence", over.includes("request is too large"), over);
  let full: unknown;
  let key = "";
  for (let at = 0; at < 80 && full === undefined; at += 1) {
    key = `/s/fill-${at}`;
    full = await put(key, ABSENT, randomBytes(60_000)).then(
      () => undefined,
      (error: unknown) => error,
    );
  }
  check(
    "a full database is an error that says nothing was stored",
    words(full).includes("nothing was stored"),
    words(full),
  );
  check("and holds no such key", Bun.deepEquals(await look(key), { there: null }), await look(key));
  check("while what was stored before still reads", (await saved("/s/fill-0")).length === 60_000, "another size");
  check("the alarm is raised", (await ctl("alarm", "list")).includes("NOSPACE"), await ctl("alarm", "list"));
  await close();
}

try {
  await Promise.all([defaults(), small()]);
} finally {
  if (started.length > 0) await docker("rm", "-f", "-v", ...started);
}
console.log(failed === 0 ? "All checks passed." : `${failed} checks failed.`);
process.exit(failed === 0 ? 0 : 1);
