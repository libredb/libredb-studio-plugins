---
"@libredb/provider-sdk": minor
---

An SQL engine can state how it lists the values of its text columns that hold few different ones, in the new optional member `agent.overlay.dialect.columnValues`, `{ compose, build }`, so Studio's agent can compare with a value as it is stored.
`compose` answers one statement that reads the engine's statistics and no table, and `build` the values of each column from its rows; the types are `AgentColumnValuesComposer`, `AgentColumnValuesBuilder` and `AgentColumnValues`.
`checkFunctionAnswer` holds the answer to the most values Studio asked for and a value to `COLUMN_VALUE_MAX_CHARACTERS`.
The manifest validator refuses the member beside no catalog capture (`column-values-without-catalog-capture`).
`agentColumnValues`, Studio's setting for it, joins the names of a stored connection that no engine declares as a field of its own.
A LibreDB Studio without this version refuses a manifest that states the member, so the order is this SDK, then a Studio released with it, and only then a provider that states it.
A manifest that leaves it out validates and reads as before.
