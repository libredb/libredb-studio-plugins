---
"@libredb/provider-etcd": patch
---

A console command that is refused without being sent is answered as `refused-before-send` with the outcome `not-sent`: one the parser refuses, a write on a read-only connection or under a protected key, a write of a key that holds a Kubernetes value or that Studio may not read, a `lease revoke` of a lease that holds a protected key or whose keys Studio may not read, and a `watch` that Query Timeout leaves no window.
It was answered as an ordinary query error whose `outcome` read `unknown`, which tells an API client that the command may have run.
