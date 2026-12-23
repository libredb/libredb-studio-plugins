---
"@libredb/provider-oxia": patch
---

A command that the console's parser refuses, and a run whose run id is malformed or already in use, are answered as `refused-before-send` with the outcome `not-sent`.
Each was answered as an ordinary query error whose `outcome` read `unknown`, which tells an API client that it may have run.
