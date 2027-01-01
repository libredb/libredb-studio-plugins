---
"@libredb/provider-loki": patch
---

A read of all rows at once asks for up to 1,000 lines at a time, about an eighth of the requests it took before.
Where a request of that size is not answered within 10 seconds, the read goes on with 127 lines at a time.
The refusal of a tenant names every rule it applies.
A read whose time is up says how long it had.
