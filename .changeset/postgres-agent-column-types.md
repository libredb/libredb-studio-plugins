---
"@libredb/provider-postgres": minor
---

The agent's column read names what a column's type holds where it said `USER-DEFINED` or `ARRAY` before.
An enumeration is given with its labels, as in `enum('new','paid')`, and an array or a type of an extension or of the database's own as it is written, as in `text[]`, `numeric(10,2)[]` or `citext`.
An enumeration whose labels take more than 8,000 characters goes by its name, and so does a domain over one.
