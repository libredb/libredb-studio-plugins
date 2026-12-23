---
"@libredb/provider-postgres": minor
---

The package lists the values of the text columns that hold few different ones, for connections whose owner lets them go to the agent's model.
They come from the server's own statistics (`pg_stats`), so no table is read, a table that was never analysed has none, and the list is as old as the last `ANALYZE`.
A column the role may not read, a table in a schema it may not use and a table whose row security holds for it are left out.
A column is listed only where the statistics hold as many values as they count, each on more than one row.
A value that repeats can be listed whatever it is, a person's name or address among them, and a rare one can be missing.
CockroachDB keeps no such statistics in `pg_stats`, so nothing is listed there.
