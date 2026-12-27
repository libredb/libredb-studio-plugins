---
"@libredb/provider-prometheus": patch
---

An empty expression is answered as `refused-before-send` with the outcome `not-sent`.
It was answered as a query error whose `outcome` read `unknown`, which tells an API client that it may have reached the server.
The sentences are the same.
