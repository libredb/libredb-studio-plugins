---
"@libredb/provider-sdk": minor
---

Allow a session to withdraw its transactional DDL guarantee through the optional `Refinement.transactionalDdl` member (`"not-guaranteed"`) without withdrawing ordinary transaction support.
Runtime refinement validation accepts `"not-guaranteed"` and refuses any other stated value as `refinement-unreadable`, and `transactionalDdlNotGuaranteed` reads it by own descriptor.
