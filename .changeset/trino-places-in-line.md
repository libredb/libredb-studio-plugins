---
"@libredb/provider-trino": patch
---

Many large results at once on one connection no longer wait for each other until their time is over.
A result keeps its place among the sixteen that are read at once until its last page.
