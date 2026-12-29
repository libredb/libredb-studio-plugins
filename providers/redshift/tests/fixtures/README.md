# Fixtures

Nothing here was recorded from a server: no Amazon Redshift was at hand when the package was written.

- `documented.json` holds the answers AWS's Database Developer Guide prints for its `SHOW` commands and system views, copied from the page each entry names.
  An empty cell of a printed table is stored as null.
- `functions.json` holds every name of the guide's function reference, the page it stands on, and whether the function only reads.
- `postgres-8.0-volatile.json` holds the volatile functions of one argument in the catalog of PostgreSQL 8.0, read from its source, and whether each acts.
- `postgres-8.0-keywords.json` holds the four lists of keywords in the grammar of PostgreSQL 8.0, read from its source: the unreserved ones and those of `func_name_keyword` can name a function without quotes, the others cannot.
