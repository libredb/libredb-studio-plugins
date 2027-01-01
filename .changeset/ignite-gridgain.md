---
"@libredb/provider-ignite": patch
---

GridGain 8 is listed as a measured product, and Test Connection and the health call it by its name.
A read-only connection to it refuses the functions it does not have itself: those of the Calcite engine, `CHARINDEX` and `GETDATE`.
It also refuses `DISTINCT ON`.
The tree shows a column without a default on GridGain as such.
A read-only connection to any server refuses a type behind the number of `TOP` or `LIMIT`, and a query in `CAST`, `CONVERT` or `TABLE` without parentheses of its own.
It refuses every function among the tables that it does not know, and every cast to `OTHER`.
