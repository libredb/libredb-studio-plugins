# Captured replies of HiveServer2's service

Each `replies.json` holds what a real server answered to the package's own calls: the call, the statement where there was one, the server's words where it refused, and the whole message in hexadecimal digits.
Each `functions.txt` holds the names `SHOW FUNCTIONS` listed there, one per line, with Impala's aggregate and analytic functions, which it lists apart.

- Servers: Apache Hive 4.2.1, Apache Impala 4.5.3 and Apache Kyuubi 1.13.0 with Spark 3.5.9, at the digests in `tests/live/servers.ts`.
- Captured: 2026-12-28, by `bun run live:hive -- --capture`, which starts each server, fills it (`tests/live/seed.ts`) and writes the files (`tests/live/captures.ts`).
- Replaced: the handles of sessions and operations, by zeros.
  Nothing else was changed, and nothing was added.

The names and values in them are made up by the seed.
