# Fixtures

No answer here was recorded from Google Cloud Spanner.

- `documented-statements.json`: the SQL examples of Spanner's reference for both dialects, read on 2026-12-29 from `docs.cloud.google.com/spanner/docs/reference`, where code samples are under the Apache License 2.0.
  Those under `read` pass the check of a read-only connection; each of those under `refused` stands beside the reason it is refused with.
- `catalog.json`: the answers Google's emulator 1.5.63 gave to the package's own statements over the catalog, for both dialects, with the DDL they were asked over.
