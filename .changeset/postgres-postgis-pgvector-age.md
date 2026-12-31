---
"@libredb/provider-postgres": patch
---

PostGIS, pgvector and Apache AGE are listed as measured products, with notes on what differs from PostgreSQL there.
On Apache AGE, put `ag_catalog` in the search path before you create a graph; an agent reads the label tables with SQL, since it cannot call `cypher()`.
