---
"@libredb/provider-postgres": patch
---

A `timestamptz` finer than a millisecond keeps its microseconds in results, and the other ISO values of its column are then written with six digits too.
A `timestamptz` before year 1, past year 9999 or under a `DateStyle` other than ISO arrives as the server's own text, where it was NULL, an error, or a form PostgreSQL does not read back.
An integer past 2^53 in a `json` or `jsonb` document, alone or in an array of them, arrives as its exact digits in a string, where a number could be rounded.
An element of a `numeric[]` that a double does not keep arrives as its exact digits, where it was rounded.
`COPY ... TO STDOUT` is refused with a sentence that says why, where it answered a success with no rows.
The slow query panel and the health check read `pg_stat_statements` on PostgreSQL 11 and 12, and on a newer server that still has the extension's version from before 1.8.
