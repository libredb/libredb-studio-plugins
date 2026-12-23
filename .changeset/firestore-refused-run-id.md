---
"@libredb/provider-firestore": patch
---

A console run whose run id is malformed or already in use is answered as `refused-before-send` with the outcome `not-sent`, and so is an Explain on the emulator, which answers none.
Each was answered as an ordinary query error whose `outcome` read `unknown`, which tells an API client that the statement may have run.
