---
"@libredb/provider-spanner": patch
---

A part of an answer and the row it goes on with may take 96 MiB of memory, two bytes for each character.
A larger one is refused with a message that says so; a row of texts that Studio can show, of at most 32 MiB, always fits.
A long list of structs is shown in half the memory it took.
