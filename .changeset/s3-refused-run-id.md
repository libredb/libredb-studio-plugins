---
"@libredb/provider-s3": patch
---

A console run whose run id is malformed or already in use is answered as `refused-before-send` with the outcome `not-sent`.
It was answered as an ordinary query error whose `outcome` read `unknown`, which tells an API client that the command may have run.
