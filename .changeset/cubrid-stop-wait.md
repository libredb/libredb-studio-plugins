---
"@libredb/provider-cubrid": patch
---

A statement that is cancelled within a tenth of a second of its start is now stopped in Studio's released image too.
The stop went to the server at once there, and one that comes before the server took the statement up finds nothing to stop: the statement then ran on, and its connection was closed after ten seconds.
