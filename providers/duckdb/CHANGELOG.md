# @libredb/provider-duckdb

## 0.3.10

### Patch Changes

- Updated dependencies [4b8df75]
  - @libredb/provider-sdk@0.23.0

## 0.3.9

### Patch Changes

- Updated dependencies [24fe744]
  - @libredb/provider-sdk@0.22.2

## 0.3.8

### Patch Changes

- Updated dependencies [ddc5f0a]
  - @libredb/provider-sdk@0.22.1

## 0.3.7

### Patch Changes

- Updated dependencies [1ebb710]
- Updated dependencies [d243716]
  - @libredb/provider-sdk@0.22.0

## 0.3.6

### Patch Changes

- Updated dependencies [dd6864b]
- Updated dependencies [e2b494f]
  - @libredb/provider-sdk@0.21.0

## 0.3.5

### Patch Changes

- Updated dependencies [94ee59c]
  - @libredb/provider-sdk@0.20.0

## 0.3.4

### Patch Changes

- 215a8ac: The lists, structs and other nested values of a large result take less memory and are read faster.
  The values of a large row are made when Studio takes the row, and no longer before anybody asked for it.
  Where the nested values of a row have more than 250,000 items together, the row shows them as their JSON text, and the result says in which columns: as values they could take many times the size of that text.
  Fewer rows with many nested values are read ahead, and a result that is not read ahead whole states no row count of its own, as any large result.
  The assistant's reads of many people at once keep the values of one answer at a time.
  Such a read counts a row of too many items by its text too, so one close to the read's limit may be refused.
  Closing a result while a read of it is under way counts every row of a statement that runs to its end.
  A field named `__proto__` in a struct or a variant is shown as any other.
- Updated dependencies [59c3a99]
- Updated dependencies [e34d64a]
  - @libredb/provider-sdk@0.19.0

## 0.3.3

### Patch Changes

- Updated dependencies [1534873]
  - @libredb/provider-sdk@0.18.0

## 0.3.2

### Patch Changes

- 4023379: The package now bundles DuckDB 2.0.1 through @duckdb/node-api 2.0.1-r.2.
  A date, or a timestamp in seconds or milliseconds, that is infinity reads `infinity` or `-infinity`; before, it read as a date such as 5881580-07-11.
  A text that begins with the character U+FEFF keeps it; before, the driver left it out.
- Updated dependencies [e428a40]
- Updated dependencies [5eb24b3]
- Updated dependencies [e428a40]
- Updated dependencies [8dad218]
- Updated dependencies [e428a40]
- Updated dependencies [ec8e095]
  - @libredb/provider-sdk@0.17.0

## 0.3.1

### Patch Changes

- Updated dependencies [fa4428e]
- Updated dependencies [a27c67b]
  - @libredb/provider-sdk@0.16.0

## 0.3.0

### Minor Changes

- ca46285: A result is read from DuckDB as Studio asks for its rows, so a large one takes no more memory than the page that shows it; before, every row of it was held at once.
  A query that ends its text is stopped where the reading stops, and every other text still runs to its end, whatever part of its rows is read.
  The databases that are open in one Studio process share one part of the server's memory: half of it less 160 MiB, or an eighth where that is more, so 96 MiB on a server of 512 MiB; before, each of them had DuckDB's own limit, 80% of the memory.
  The ones at work share that part equally, an idle one gives way to them, and a statement that needs more than there is fails with DuckDB's "Out of Memory Error" and what the server gives.
  A second after its last statement a database drops what it cached of its files.
  A database computes with one thread for each 32 MiB of that part, and has four more for each of those to wait for files; before, DuckDB made four for each processor of the machine, for every open database.
  A transaction that a text leaves open belongs to the request that sent it: other requests on the same connection wait until it is rolled back at the end of that request, where before what they sent ran inside it and was undone with it.
  After a failure it cannot undo, DuckDB refuses every statement on a database until nobody has it open: the package closes such a database for all its sessions, opens it again and tells each of them once, where it stayed unusable before until the last of them was closed.
  A statement can be cancelled while it waits as well, a cancel that comes before the engine has begun is no longer lost, and the agent's reads are cancelled like the editor's.
  The agent's read runs only the first statement of a text again, as it did before DuckDB 2.0.
  A text with a statement DuckDB cannot read is refused before any of it runs; before, the statements in front of that one had run.

### Patch Changes

- Updated dependencies [6edc81e]
  - @libredb/provider-sdk@0.15.1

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
