---
"@libredb/provider-sdk": minor
"@libredb/provider-mssql": patch
"@libredb/provider-mysql": patch
"@libredb/provider-postgres": patch
---

`SELECT ... INTO` is read as the write it is.
A grammar states with `selectInto` where a SELECT takes an `INTO`, as PostgreSQL's, SQL Server's and MySQL's now do, and `readSelectInto` finds the clause under it.
On SQL Server such a statement is sent as written: the row bound of a page is no longer put into it, so a copied table holds every row and not the first page.
On PostgreSQL Explain declines it and says why, since a plan measured by running the statement created the table.
SQL Server's grammar now states that a backslash escapes no quote, so a statement with a text such as `'C:\'` is read to its end.
