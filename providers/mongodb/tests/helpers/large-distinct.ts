/**
 * The child a test starts under Node with a small heap: it sends a `distinct` to the server on the port it is told,
 * reads its values to their end, and prints how many they are and the last one as a line of JSON.
 */
import * as mongodbDriver from "mongodb";
import { MongoDBSession } from "../../src/session";

const connection = { host: "127.0.0.1", port: Number(process.argv[2]), database: "shop" };
const pool = { min: 0, max: 1, idleTimeout: 30_000, acquireTimeout: 5_000 };
const session = new MongoDBSession(connection, { pool, queryTimeout: 5_000 }, {}, mongodbDriver);
await session.connect();
const { reader } = await session.query('{"collection":"things","operation":"distinct","field":"ref"}');

let values = 0;
let last: unknown;
for (let done = false; !done;) {
  // oxlint-disable-next-line no-await-in-loop -- a reader answers one part after another.
  const part = await reader!.read();
  values += part.rows.length;
  last = part.rows.at(-1)?.[0] ?? last;
  done = part.done;
}
await reader!.close();
await session.disconnect();
process.stdout.write(JSON.stringify({ values, last }));
