---
"@libredb/provider-snowflake": patch
---

A console run whose run id is malformed or already in use is answered as `refused-before-send` with the outcome `not-sent`, and so is a `USE`, a transaction statement on its own and a request with bound parameters.
Each was answered as an ordinary query error whose `outcome` read `unknown`, which tells an API client that the statement may have run.
