# Answers of Presto 0.300 and 0.287

One folder for a release, captured from `prestodb/presto` by the digests in the manifest's `compatibility`, with the images' own `tpch` and `memory` catalogs.

- `containers.json`: statements whose cells are arrays, maps and rows, each with its columns as they were declared and its rows as the server wrote them.
- `plan-<name>.json`: the answer to `EXPLAIN (TYPE DISTRIBUTED, FORMAT JSON)` in front of the statement the file names.
- `functions.txt`: the names `SHOW FUNCTIONS` lists, each once.
  They were read through for one that writes, or that opens an address its caller names, and none does.
  `tests/live/presto-live.ts` fails on a name that is not in the list, so a new one is read before the release is stated as supported.

Each was asked with `X-Presto-User`, `X-Presto-Source: libredb-studio` and `X-Presto-Time-Zone: UTC`, the headers this package sends, for example:

```bash
curl -s -H 'X-Presto-User: libredb' -H 'X-Presto-Time-Zone: UTC' -d "SELECT ARRAY[ARRAY[1, 2], NULL]" http://127.0.0.1:8080/v1/statement
```

`nextUri` is followed until the page that has `data`.
