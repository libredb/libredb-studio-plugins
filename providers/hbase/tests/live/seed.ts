/** What the live check plants in a server before anything is asked of it. */
import { FAMILIES, hostileCells, numbers } from "../helpers/model";
import type { Server } from "./server";
import { shell } from "./stack";

export const MODEL_SEED = 20_261_229;
export const WIDE = 100_000;
export const LARGE = 9 * 1_048_576;
export const MANY = 20_000;
/** Tables named as other places of the server are. */
export const PLACES = ["version", "namespaces"];
/** The keys the regions of the table `split` begin with. */
export const SPLITS = ["\0/*", "abc", "abc!", "\x7f"];
export const nameOf = (at: number): string => String(at).padStart(6, "0");

function* wideRow() {
  for (let at = 0; at < WIDE; at += 1) yield { row: "one", column: `d:${nameOf(at)}`, value: String(at) };
  yield { row: "two", column: "d:q", value: "behind it" };
}
function* manyRows() {
  for (let at = 0; at < MANY; at += 1) yield { row: nameOf(at), column: "d:q", value: String(at) };
}

export async function seed(server: Server): Promise<void> {
  const families = FAMILIES.map((name) => `{NAME => '${name}', VERSIONS => 3}`).join(", ");
  const splits = SPLITS.map((key) => `"${key.replaceAll(/[^!-~]/g, (each) => `\\x${byteOf(each)}`)}"`).join(", ");
  shell([
    "create 'orders', {NAME => 'd', VERSIONS => 3}, 'e'",
    "create_namespace 'shop'",
    "create 'shop:orders', 'd'",
    `create 'model', ${families}`,
    `create 'split', 'd', SPLITS => [${splits}]`,
    "create 'split.one', 'd'",
    "create 'resting', 'd'",
    ...["keys", "work", "wide", "large", "many", ...PLACES].map((name) => `create '${name}', 'd'`),
  ]);
  await server.put("orders", [
    { row: "r1", column: "d:amount", value: "10", timestamp: "100" },
    { row: "r1", column: "d:amount", value: "12", timestamp: "200" },
    { row: "r1", column: "e:", value: "", timestamp: "100" },
    { row: "r2", column: "d:name", value: "grüße, 世界", timestamp: "100" },
    { row: Buffer.from([0, 0xff]), column: Buffer.from("d:\x01"), value: Buffer.from([0, 42, 0xff]), timestamp: "100" },
  ]);
  await server.put("shop:orders", [{ row: "s1", column: "d:q", value: "1", timestamp: "100" }]);
  await server.put("resting", [{ row: "r", column: "d:q", value: "1", timestamp: "100" }]);
  const cells = hostileCells(numbers(MODEL_SEED), 400);
  await server.put(
    "model",
    cells.map(({ row, family, qualifier, timestamp, value }) => ({
      row,
      column: Buffer.concat([family, Buffer.from(":"), qualifier]),
      value,
      timestamp,
    })),
  );
  await server.put("wide", wideRow());
  await server.put("many", manyRows());
  await server.put("large", [
    { row: "a", column: "d:q", value: "before it" },
    { row: "b", column: "d:q", value: Buffer.alloc(LARGE, 0xfe) },
    { row: "c", column: "d:q", value: Buffer.alloc(LARGE, 0x78) },
    { row: "d", column: "d:q", value: "behind it" },
  ]);
  shell(["disable 'resting'"]);
}

const byteOf = (character: string): string => character.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0");
