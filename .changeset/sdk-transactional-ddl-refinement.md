---
"@libredb/provider-sdk": minor
---

Allow a session to withdraw its transactional DDL guarantee through the optional `Refinement.transactionalDdl` member (`"not-guaranteed"`) without withdrawing ordinary transaction support.
Runtime refinement validation accepts `"not-guaranteed"` and refuses any other stated value as `refinement-unreadable`, and `transactionalDdlNotGuaranteed` reads it by own descriptor.
A host whose SDK is older than the member refuses the `open` of a session that states it, so a package states it only once its host has this SDK.
