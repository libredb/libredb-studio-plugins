---
"@libredb/provider-postgres": patch
---

A server that asks for a sign-in the driver does not know is a connection error of the call that opened the connection, and it names what the server asked for.
A message of any other kind that the driver cannot read, such as an error whose fields do not end, ends its connection with an error too.
