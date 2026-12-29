---
"@libredb/provider-hive": patch
---

Over the binary transport, a statement that is stopped while it waits for another one of the same tab is answered at once, is not sent, and leaves the session and the other statement as they are.
A page is read as exactly as many rows as Studio asks for, and the answer says that the page was applied.
