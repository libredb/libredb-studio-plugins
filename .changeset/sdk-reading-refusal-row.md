---
"@libredb/provider-sdk": minor
---

`checkAgentReadingAnswer` answers a declared refusal with the reading's own row for its code: the read answer is now `{ kind: "refused", code, refusal }`, a frozen record of the check's own, `refusal` the row by reference, where it used to be the package's object by reference.
The answer's type is the new `DeclaredAgentReadingAnswer`, which is assignable to `AgentReadingAnswer`, so a caller typed against the old answer still compiles.
Rows and `over-ceiling` are answered as before.
The testing kit's `checkAgentReading` and served `agent.reading` still answer a declared refusal in the package's own form, `{ kind: "refused", code }`.
