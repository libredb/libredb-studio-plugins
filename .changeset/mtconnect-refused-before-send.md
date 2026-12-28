---
"@libredb/provider-mtconnect": patch
---

A request line the package refuses, such as a route it does not know or a parameter the route does not take, is answered as `refused-before-send` with the outcome `not-sent`.
It was answered as a query error whose `outcome` read `unknown`, which tells an API client that it may have reached the agent.
The sentences are the same, except that an asset id or a device of `.` or `..` is now refused as a dot segment.
Such an asset id is answered with the code `QUERY_ERROR`, where it was `CONFIG_ERROR`.
