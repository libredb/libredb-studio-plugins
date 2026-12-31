---
"@libredb/provider-postgres": patch
---

PostGIS, pgvector and Apache AGE are listed as measured products, with notes on what differs from PostgreSQL there.
On Apache AGE, put `ag_catalog` in the search path before you create a graph; an agent reads the label tables with SQL, since it cannot call `cypher()`, and needs no right on `ag_catalog` for it.
An agent's session refuses the functions of PostGIS that run a name or an expression given to them as a text, `ST_MapAlgebra`, `ST_ValueCount` and `ST_FindExtent` among them.
A running container of the `apache/age` image is found as a PostgreSQL server, as those of PostGIS and pgvector are.
