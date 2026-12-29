---
"@libredb/provider-trino": patch
---

A cancel on Trino and Presto ends a statement also where it comes before the cluster has taken the statement up, for which it waits up to 5 seconds.
It is answered as done only where the coordinator took the termination or the statement was never sent.
The documentation of Trino says that the edit of a function makes the connection's user its owner.
