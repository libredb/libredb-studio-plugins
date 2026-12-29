---
"@libredb/provider-firestore": patch
---

The status, the reason, the retry delay and the permission's name of an error answer are checked for the credential as the message is, and at most 300 characters of each are shown.
The link that turns a disabled API on is checked too, and left out when it is longer than 2,000 characters.
The access token a request carried is looked for in its error answer, beside the secrets of the credential.
A service account's private key is found with or without the line feed at its end.
