---
"@libredb/provider-trino": patch
---

A cancel on Trino and Presto, and the abort or the deadline of a run, end a statement also where they come before the cluster has taken the statement up, for which they wait up to 5 seconds.
A statement whose first link was not asked for yet never runs, and one that the cluster has already is ended at once.
A cancel is answered as done only where the cluster had the statement and the coordinator took the termination, or where the cluster was never asked to run it.
The documentation says that a cancelled write may have been carried out all the same, and that the edit of a function on Trino makes the connection's user its owner.
