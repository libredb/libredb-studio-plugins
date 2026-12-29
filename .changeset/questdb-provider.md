---
"@libredb/provider-questdb": minor
---

A new provider for QuestDB over its HTTP interface.
It lists tables, views, materialized views and live views with their columns, their statement, their state and their partitions, and runs one SQL statement at a time, `SAMPLE BY`, `LATEST ON` and `ASOF JOIN` included.
A page is asked for beside the statement, so the text is sent as it was typed, and integers beyond what a JavaScript number holds keep every digit.
Cancel ends a write on the server and says whether it did.
On a read-only connection a statement runs only where the server itself called the same text a read.
It has been run against QuestDB 9.3.5 and 10.4.0.
