---
"@libredb/provider-hive": patch
---

Where the statement that opens the session of a tab is stopped, the other statements of the tab that wait for it open a session of their own and run.
Statements of a tab that find its session stopped share the one that is opened next, so no session is left open without an owner.
