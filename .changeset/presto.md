---
"@libredb/provider-trino": minor
---

Presto is a connection type of its own, tested on 0.300 and 0.287.

- It has the editor with paging and cancel, the tree of catalogs, schemas, tables and views with their sources, the plan, the monitoring panels and Terminate Query.
- A view's definition can be edited where the server prints whose rights the view runs with, and the plan names the owner whose rights the edit takes away.
- A read-only connection sends only a statement that reads, in a read-only transaction of the server.
- Agent mode and MCP's data tools are closed for it.

For a Trino connection two sentences and the close of a session change.
A connection of type Trino to a Presto server now says that the type is the wrong one.
A sign-in that is refused with an HTML page is told by its status alone, without the page.
Closing a session ends a statement that the cluster has not taken up yet as well, and waits for that at most 5 seconds.
