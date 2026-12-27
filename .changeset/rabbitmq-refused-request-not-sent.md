---
"@libredb/provider-rabbitmq": patch
---

A request this package refuses before it is sent is answered as `refused-before-send` with the outcome `not-sent`, where it was a query error with the outcome `unknown`.
An API client sees this for a peek at an exchange or at a queue Studio does not peek at, for a stream read that names an exchange or a queue that is no stream, and for a stream read on a connection with no AMQP port.
For the missing AMQP port the error's `code` also changes, from `CONFIG_ERROR` to `QUERY_ERROR`.
A malformed request is `not-sent` from this package too, but Studio already refuses it before it reaches the package, so an API client sees no change there.
In agent mode the run's record says that such a read was not sent, and a read on a connection with no AMQP port is recorded with its sentence, where it ended the run with an internal error.
Over MCP the answer says that the statement was refused before it reached the database, and the audit reason is `mcp_statement_refused`, where it was `mcp_execution_failed`.
A console read or peek that names an exchange now says so, where it said that the virtual host has no exchange of that name.
For a name no queue has, the console therefore asks the broker one more question, and a failure of that question is the answer, as it already is in agent mode.
A read or a peek that was sent keeps the kind of error it had.
