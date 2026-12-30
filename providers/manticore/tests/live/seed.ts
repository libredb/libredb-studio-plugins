/** What the live check's server is filled with: a table of every type, one of each kind, and one of 100,000 rows. */
import { must, type Server } from "./stack";

const MANY = 100_000;
const AT_ONCE = 10_000;

const SEED: readonly string[] = [
  "CREATE TABLE types (title text, body text stored, tag string, n int, big bigint, f float, b bool, ts timestamp, m multi, m64 multi64, j json)",
  "INSERT INTO types (id, title, body, tag, n, big, f, b, ts, m, m64, j) VALUES (1, 'red fox', 'it\\'s \\\\ \"here\"', 'ü\\n', 7, 9007199254740993, 1.5, 1, 1700000000, (3,1,2), (9007199254740993), '{\"a\":{\"b\":[1,2.5,null]}}')",
  "INSERT INTO types (id, title, big, n) VALUES (9223372036854775807, 'blue fox', -9223372036854775807, 4294967295)",
  "INSERT INTO types (id, big) VALUES (3, 9007199254740991)",
  "CREATE TABLE parts (tid bigint, name string)",
  "INSERT INTO parts (id, tid, name) VALUES (1, 1, 'one')",
  "CREATE TABLE columnar1 (title text indexed attribute, price float, tags multi, doc json secondary_index='1') engine='columnar' min_infix_len='2'",
  "INSERT INTO columnar1 (id, title, price, tags, doc) VALUES (1, 'walker', 1.25, (1,2), '{\"k\":{\"m\":1}}'), (2, 'talker', 2.5, (3), '{\"k\":{\"m\":2}}')",
  "FLUSH RAMCHUNK columnar1",
  "CREATE TABLE vectors (title text, v float_vector knn_type='hnsw' knn_dims='2' hnsw_similarity='l2')",
  "INSERT INTO vectors (id, title, v) VALUES (1, 'a', (1,2)), (2, 'b', (3,4))",
  "CREATE TABLE `1st` (title text, `select` int, `@timestamp` timestamp)",
  "CREATE TABLE rules (title text, n int) type='percolate'",
  "INSERT INTO rules (query, tags, filters) VALUES ('fox', 'a,b', 'n>1')",
  "CREATE TABLE every type='distributed' local='types' local='1st'",
  "CREATE TABLE big (title text, s string, g int, n int, f float)",
];

/** Names hold letters of any script from 29 on. */
const OTHER_LETTERS = "CREATE TABLE ünï (title text)";

export async function seed(server: Server): Promise<void> {
  const rows = Array.from({ length: MANY / AT_ONCE }, (_, part) => {
    const values = Array.from({ length: AT_ONCE }, (_none, at) => {
      const id = part * AT_ONCE + at + 1;
      return `(${id},'word${id % 100} fox','${id % 1_000}',${id % 50},${id},${id / 2})`;
    });
    return `INSERT INTO big (id, title, s, g, n, f) VALUES ${values.join()}`;
  });
  const letters = server.version.startsWith("27.") ? [] : [OTHER_LETTERS];
  for (const statement of [...SEED, ...letters, ...rows]) {
    // oxlint-disable-next-line no-await-in-loop -- each builds on the one before.
    await must(server, statement);
  }
}
