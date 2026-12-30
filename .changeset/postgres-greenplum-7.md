---
"@libredb/provider-postgres": patch
---

Greenplum 7 is listed as a measured product, with notes on what differs from PostgreSQL there: an agent reads 0 scans for every index, foreign keys are not enforced, and the object browser leaves out external tables.

Greenplum 6 is not supported: its object browser shows no columns.

On Greenplum and Apache Cloudberry, an agent session now refuses a role that may INSERT into an external table or into a foreign table that takes rows.
Give the agent a role without that right; one with SELECT alone opens as before.
