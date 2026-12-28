---
"@libredb/provider-etcd": patch
---

On a read-only connection a write command is refused at once, in place of a question about a write that cannot run.
A write that reaches a Kubernetes storage prefix or `compact_rev_key`, which is refused on every connection, is refused at once too.
It takes a LibreDB Studio that tells the package the connection; an older one still asks first, and the write is refused when it runs, as before.
