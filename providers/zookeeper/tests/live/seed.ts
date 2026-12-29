/** What the live check finds on the server: values of each form, names, rights, a level of many nodes and an ephemeral. */
import { OPEN } from "../helpers/nodes";
import { openWriter, type Writer } from "./writer";

export const MANY = 12_000;
export const nameOf = (at: number): string => `node-${String(at).padStart(6, "0")}`;
const OWN = [[31, "auth", ""]] as const;

/** Answers the client whose session the ephemeral node belongs to: the node is there until it is closed. */
export async function seed(port: number, password: string, large = 0): Promise<Writer> {
  const writer = await openWriter(port, `ann:${password}`);
  const { create } = writer;
  await create("/app");
  await create("/app/config", '{"limit":10,"id":9007199254740993}');
  await create("/app/text", "grüße, 世界");
  await create("/app/bytes", Buffer.from([0, 255, 254, 1]));
  await create("/app/empty", "");
  await create("/app/live", "here", OPEN, 1);
  await create("/names");
  for (const name of ["with space", "ünï", "it's", '"quoted"', "-s", "a.b", "日本"]) {
    // oxlint-disable-next-line no-await-in-loop -- one node after another, so that their numbers are in order.
    await create(`/names/${name}`, name);
  }
  await create("/mixed");
  await create("/mixed/closed", "secret of ann", OWN);
  await create("/mixed/open", "for all");
  await create("/listed", "x", [
    [1, "world", "anyone"],
    [31, "auth", ""],
    [5, "ip", "127.0.0.1"],
  ]);
  await create("/big");
  await Promise.all(["a", "b", "c"].map((name) => create(`/big/${name}`, Buffer.alloc(900_000, name))));
  await create("/many");
  await fill(writer, "/many", MANY);
  await create("/work");
  if (large > 0) {
    await create("/large");
    await fill(writer, "/large", large);
  }
  return writer;
}

async function fill({ create }: Writer, path: string, count: number): Promise<void> {
  for (let from = 0; from < count; from += 2_000) {
    const names = Array.from({ length: Math.min(2_000, count - from) }, (_, at) => nameOf(from + at));
    // oxlint-disable-next-line no-await-in-loop -- so many are out at once and not more.
    await Promise.all(names.map((name) => create(`${path}/${name}`, "x")));
  }
}
