---
"@libredb/provider-mysql": minor
---

The sessions panel names who a running statement says sent it, read from the comment the sending tool wrote into it, and shows the statement without that comment.
The comment at the end of a statement is read before the statement is cut to 500 characters.
A session that runs a prepared statement, whose command is `Execute`, counts as active now and no longer as other.
The panel's own statement is one of them, so an idle server shows one active session.
