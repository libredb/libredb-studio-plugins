---
"@libredb/provider-db2": patch
---

The package now bundles db2-node 1.0.27, whose native addons answer Db2 LUW requests without the fixed reply waits of 1.0.25 and retry the intermittent "database not found" refusal Db2 12.1 gives a parallel connect.
CLOB, DBCLOB and BLOB columns stay out of the grid's inline editor until the driver's fix for values bound to such columns is measured against a live server.
