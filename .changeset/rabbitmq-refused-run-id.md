---
"@libredb/provider-rabbitmq": patch
---

A console run whose run id is malformed or already in use is answered as `refused-before-send` with the outcome `not-sent`, and so is an empty request.
Each was answered as an ordinary query error whose `outcome` read `unknown`, which tells an API client that the request may have run.
