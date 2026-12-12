---
"@libredb/provider-mysql": patch
---

A connection string is refused where the connection's SSL / TLS settings choose a mode other than `disable`: connect on Host and Port to use that mode, or choose `disable` and set TLS with the string's `ssl` parameter. Where the settings choose no mode, the string's own `ssl` decides.
A connection string with a TLS parameter the driver does not read, such as `ssl-mode`, is refused with a sentence that says to set TLS with the string's `ssl` parameter, or to connect on Host and Port.
