---
"@libredb/provider-d1": patch
---

An answer of D1 may hold 32 MiB, as many as a page of Studio shows, where it could hold the 50 MB that D1 sends: a larger one is refused, and a `LIMIT` or fewer columns read it in parts.
