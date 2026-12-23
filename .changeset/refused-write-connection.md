---
"@libredb/provider-sdk": patch
---

A request sent after a refused one no longer waits for its time limit when the server left the refused body unread and the connection open.
The byte and text transports now close the connection of a request that carried a body and was answered 400 or above, and the next request opens a new one.
A refused request without a body, and an accepted one with a body, still leave their connection open for the next request.
