---
"@libredb/provider-s3": patch
---

On a connection that allows no writes, or is read-only, a write command is refused at once, in place of a dialog that asks for the connection's name and speaks of a deletion that cannot happen.
It takes a LibreDB Studio that tells the package the connection; an older one still asks first, and the command is refused when it runs, as before.
