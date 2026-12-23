---
"@libredb/provider-etcd": patch
---

A console command that is refused without being sent is answered as `refused-before-send` with the outcome `not-sent`: one the parser refuses, a write on a read-only connection or under a protected key, a write onto a stored Kubernetes value, and a `lease revoke` of a protected lease.
It was answered as an ordinary query error whose `outcome` read `unknown`, which tells an API client that the command may have run.
