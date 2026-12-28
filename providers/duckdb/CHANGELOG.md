# @libredb/provider-duckdb

## 0.2.13

### Patch Changes

- Updated dependencies [00ff214]
- Updated dependencies [00ff214]
  - @libredb/provider-sdk@0.15.0

## 0.2.12

### Patch Changes

- Updated dependencies [a10385b]
- Updated dependencies [68f1e43]
- Updated dependencies [ff26c6f]
- Updated dependencies [875c691]
  - @libredb/provider-sdk@0.14.0

## 0.2.11

### Patch Changes

- aaa7cae: A statement refused for a Unicode space DuckDB would read as a space is answered as `refused-before-send` with the outcome `not-sent`.
  It was answered as a query error whose `outcome` read `unknown`, which tells an API client that it may have reached the database.
  The sentences are the same.
- Updated dependencies [a6f689f]
- Updated dependencies [57ce233]
  - @libredb/provider-sdk@0.13.0

## 0.2.10

### Patch Changes

- Updated dependencies [8412787]
- Updated dependencies [92b7e9f]
- Updated dependencies [94b8c82]
  - @libredb/provider-sdk@0.12.0

## 0.2.9

### Patch Changes

- Updated dependencies [3bd9bb7]
  - @libredb/provider-sdk@0.11.0

## 0.2.8

### Patch Changes

- 9872c4f: The refusal of another file on a session denied file access names `LIBREDB_ADMIN_FILE_ACCESS`, the server setting that gives an administrator the full reach.
- Updated dependencies [6bd9b56]
  - @libredb/provider-sdk@0.10.1

## 0.2.7

### Patch Changes

- Updated dependencies [f11c965]
- Updated dependencies [70f11a0]
- Updated dependencies [118f133]
- Updated dependencies [2f253ba]
- Updated dependencies [029f99c]
  - @libredb/provider-sdk@0.10.0

## 0.2.6

### Patch Changes

- Updated dependencies [bd15e93]
- Updated dependencies [2ca72df]
- Updated dependencies [5df21f5]
  - @libredb/provider-sdk@0.9.0

## 0.2.5

### Patch Changes

- Updated dependencies [b45a874]
- Updated dependencies [ea7d0cf]
- Updated dependencies [f29dc6e]
- Updated dependencies [e4854c7]
- Updated dependencies [fb97692]
  - @libredb/provider-sdk@0.8.0

## 0.2.4

### Patch Changes

- Updated dependencies [6173858]
  - @libredb/provider-sdk@0.7.0

## 0.2.3

### Patch Changes

- Updated dependencies [d250d16]
  - @libredb/provider-sdk@0.6.0

## 0.2.2

### Patch Changes

- Updated dependencies [fe05957]
  - @libredb/provider-sdk@0.5.0

## 0.2.1

### Patch Changes

- 7657666: The bundle carries the code of `@libredb/provider-sdk` 0.4.0, with no change in behaviour.

## 0.2.0

### Minor Changes

- d58da52: The package now bundles DuckDB 2.0.1 through @duckdb/node-api 2.0.1-r.1, so statements run with DuckDB 2.0's SQL: the single-arrow lambda `x -> x + 1` is refused unless rewritten as `lambda x: x + 1`, `~` matches part of a string, `//` and `%` by zero raise an error, and any error inside an explicit transaction aborts it.
  A database file the package creates is written in DuckDB 2.0's storage format, which DuckDB releases before 2.0 cannot open; an existing file keeps its storage version.
  The read-only statement guard also refuses DuckDB 2.0's new file readers `parquet_page_index`, `read_single_csv_file`, `read_single_json_file` and `read_single_parquet_file`.

## 0.1.1

### Patch Changes

- 99cda5a: Every package's npm page now links to its source directory and to the repository's issues, and each provider package's page shows a README.
