---
"@libredb/provider-rabbitmq": patch
---

On a connection whose Broker operations does not allow a peek, or that is read-only, a peek is refused at once, in place of a question about a peek that cannot run.
It takes a LibreDB Studio that tells the package the connection; an older one still asks first, and the peek is refused when it runs, as before.
