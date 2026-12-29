---
"@libredb/provider-iotdb": minor
---

A new provider for Apache IoTDB, over its native protocol, with a connection type for the tree model and one for the table model.
It lists the paths with their devices and series, and the databases with their tables and views, each with its definition or what the server says of it.
It runs one statement at a time and reads its rows as they are asked for, with times to the nanosecond.
Cancel ends a statement on the server, and never one of another connection.
A read-only connection sends only reads this package knows, and refuses every other statement and function before it connects.
It has been run against Apache IoTDB 1.3.7 and 2.0.12.
