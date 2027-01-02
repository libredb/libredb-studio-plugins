---
"@libredb/provider-sdk": minor
---

A session of the active sessions panel may state in `sender` who its statement says sent it: a name, a part such as a page, a job or a tool, and everything the statement's comment says.
`readStatementSender` in `@libredb/provider-sdk/sql` reads it from the statement's text under an engine's grammar, and answers the statement without that comment, cut at 500 characters.
`checkPanelAnswer` refuses a sender that names nobody or holds a text past `STATEMENT_SENDER_MAX`, and a host whose SDK is older refuses the member.
