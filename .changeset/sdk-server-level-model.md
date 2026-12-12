---
"@libredb/provider-sdk": minor
---

The compose entry exports `composeServerLevelModel`, which answers the object model of a connection that reaches the whole server: the engine's composed model with its server level put above its container levels as the level `SERVER_LEVEL_CONTAINER_ID`, `catalog`, in the level's own words, every other member as composed.
A model that states a `catalog` level already, which the validator refuses for an engine that states a server level, is refused by a thrown error naming `server-level-catalog-declared`.
The validator's rule `server-level-catalog-declared` reads the same constant.
