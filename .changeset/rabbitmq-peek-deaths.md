---
"@libredb/provider-rabbitmq": minor
---

A peeked message says why it was dead-lettered, in four columns before its headers: `death_reason`, `death_queue`, `death_count` and `first_died_at`.
They are read from the last death in its `x-death` header, and are empty for a message that was never dead-lettered.
The warning for a payload nested too deep to show as text now counts cells, since a peeked message's words can be one too.
