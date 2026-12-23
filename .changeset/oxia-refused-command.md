---
"@libredb/provider-oxia": patch
---

A command that the console's parser refuses is answered as `refused-before-send` with the outcome `not-sent`.
It was answered as an ordinary query error whose `outcome` read `unknown`, which tells an API client that the command may have run.
