---
"@libredb/provider-mysql": patch
---

A result that is still being read when its transaction is let go of, five minutes after the BEGIN or as the session closes, ends with its page also where the statement ended the transaction itself.
The page then sent a second ROLLBACK behind the one that closes the connection, and could wait for its answer for ever.
